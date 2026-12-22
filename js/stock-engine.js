/* Phase 2 — stock faisant autorité : écriture CAS sur CouchDB, journal de reprise.
   En recette, le même moteur fonctionne sur PouchDB local. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.StockerStock = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';
  const STATE_PREFIX = 'stock_state::';
  const MOVEMENT_PREFIX = 'stock_movement::';
  const RETRIES = 12;
  const codeOf = value => String(value ?? '').trim().toLowerCase();
  const stateId = code => STATE_PREFIX + codeOf(code);
  const isMissing = error => error?.status === 404;
  const isConflict = error => error?.status === 409;
  const isStockState = doc => String(doc?._id || '').startsWith(STATE_PREFIX) || doc?.type === 'stock_state';
  // Les états et nouveaux mouvements sont écrits directement sur la base de référence.
  // Une réplication depuis un cache ancien ne doit pas créer une branche divergente.
  const pushFilter = doc => !isStockState(doc) && !String(doc?._id || '').startsWith(MOVEMENT_PREFIX);
  class StockRefusal extends Error {
    constructor(message) { super(message); this.name = 'StockRefusal'; this.blocked = true; }
  }
  const reject = message => { throw new StockRefusal(message); };
  function number(value, label) {
    if (value === '' || value === null || value === undefined || !Number.isFinite(Number(value)) || Number(value) < 0) reject(label + ' invalide.');
    return Number(value);
  }
  const round = value => Number(value.toFixed(8));
  const createdTime = doc => Date.parse(doc?.created_at || doc?._id || doc?.date_sortie || '');
  const movementTime = doc => Date.parse(doc?.date_sortie || doc?.created_at || doc?._id || '');
  const seq = state => Number.isSafeInteger(state?.stock_event_seq) && state.stock_event_seq >= 0 ? state.stock_event_seq : 0;
  function stockConflict(doc) {
    if (doc?._conflicts?.length) reject('Conflit de révisions existant : contactez Admin avant de modifier ce produit.');
  }
  function newId() {
    if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') throw Error('Générateur sécurisé indisponible : saisie non enregistrée.');
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return MOVEMENT_PREFIX + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }
  async function getOrNull(db, id) {
    try { return await db.get(id, {conflicts:true}); }
    catch (error) { if (isMissing(error)) return null; throw error; }
  }
  function validateMovement(operation) {
    const record = operation.record;
    if (!record || !operation.id?.startsWith(MOVEMENT_PREFIX) || record._id !== operation.id || !codeOf(record.code_produit)) reject('Saisie incomplète.');
    if (!['sortie','entree','regularisation'].includes(record.type_mouvement)) reject('Type de mouvement invalide.');
    if (!['ER-MG','ER-MP'].includes(String(record.magasin || '').trim().toUpperCase())) reject('Magasin non suivi.');
    if (!record.compte_operateur || !record.axe1) reject('Compte opérateur ou service manquant.');
    if (!Number.isFinite(Date.parse(record.date_sortie))) reject('Date de mouvement invalide.');
    const qty = number(operation.quantity, 'Quantité');
    if (record.type_mouvement !== 'regularisation' && qty <= 0) reject('La quantité doit être supérieure à zéro.');
    if (record.type_mouvement === 'regularisation' && !String(record.remarques || '').trim()) reject('Motif de régularisation requis.');
    return qty;
  }
  function calculateMovement(operation, state) {
    const qty = validateMovement(operation);
    const record = operation.record;
    const type = record.type_mouvement;
    const before = number(state.stock_actuel, 'Stock actuel');
    let min = number(state.stock_min, 'Seuil minimum');
    let max = number(state.stock_max, 'Seuil maximum');
    const expected = operation.expected || {};
    if (operation.changeThresholds) {
      if (record.compte_operateur !== 'Admin') reject('Modification des seuils interdite.');
      if (min !== expected.min || max !== expected.max) reject('Les seuils ont changé : rechargez puis validez à nouveau.');
      min = number(record.stock_min, 'Seuil minimum');
      max = number(record.stock_max, 'Seuil maximum');
    }
    if (min > max) reject('Seuils de stock incohérents.');
    if (type === 'regularisation') {
      // Un comptage physique ne se rejoue jamais sur une base différente.
      const unchanged = expected.sequence !== null && expected.sequence !== undefined ?
        seq(state) === expected.sequence : !!expected.rev && expected.rev === state._rev;
      if (!state._rev || !unchanged || before !== expected.before || qty === before) reject('Comptage physique obsolète : rechargez le stock et recommencez le comptage.');
    }
    const after = round(type === 'regularisation' ? qty : before + (type === 'entree' ? qty : -qty));
    if (!Number.isFinite(after) || after < 0) reject('Stock disponible insuffisant : saisie à vérifier.');
    const eventSeq = seq(state) + 1;
    const date = new Date().toISOString();
    const result = {...record, stock_transaction_id:operation.id, created_at:date, stock_event_seq:eventSeq,
      stock_avant:before, stock_apres:after, stock_actuel:after, stock_min:min, stock_max:max,
      quantité_consommee:type === 'sortie' ? qty : 0,
      a_commander:after === 0 || after <= min || (operation.manualOrder && record.compte_operateur === 'Admin') ? 'Oui' : 'Non'};
    if (type === 'entree') result.quantite_receptionnee = qty; else delete result.quantite_receptionnee;
    if (type === 'regularisation') result.ecart_stock = round(after - before); else delete result.ecart_stock;
    const next = {...state, stock_actuel:after, stock_min:min, stock_max:max, stock_event_seq:eventSeq,
      updated_at:date, pending_movement:result};
    if (type === 'regularisation') next.last_stock_correction = {id:operation.id, date, sequence:eventSeq, type:'regularisation'};
    return {next, result};
  }
  function cancellationDelta(doc) {
    const type = doc.type_mouvement || 'sortie';
    const delta = type === 'sortie' ? Number(doc.quantité_consommee ?? doc.quantite_consommee) :
      type === 'entree' ? -Number(doc.quantite_receptionnee) :
      type === 'regularisation' ? -Number(doc.ecart_stock) : NaN;
    if (!Number.isFinite(delta) || delta === 0 || (type === 'sortie' && delta < 0) || (type === 'entree' && delta > 0)) reject('Quantité historique non valide.');
    return delta;
  }
  function cancellationPlan(state, doc, legacyCorrections = []) {
    if (!state || !doc || codeOf(state.code_produit) !== codeOf(doc.code_produit || doc.codeproduit)) reject('Mouvement ou état de stock introuvable.');
    stockConflict(state); stockConflict(doc);
    if (state.annulations?.[doc._id]) reject('Mouvement déjà annulé.');
    if (Object.values(state.demandes_achat || {}).some(order => (order?.entrees || []).includes(doc._id))) {
      reject('Cette entrée est liée à une demande d’achat : contactez Admin pour traiter le suivi avant annulation.');
    }
    const created = createdTime(doc);
    const barriers = [...legacyCorrections, ...(state.last_stock_correction ? [state.last_stock_correction] : []),
      ...Object.entries(state.inventaires || {}).map(([id, inventory])=>({id,date:inventory.date,sequence:inventory.stock_event_seq}))];
    for (const barrier of barriers) {
      if (barrier.id === doc._id) continue;
      if (Number.isSafeInteger(barrier.sequence) && Number.isSafeInteger(doc.stock_event_seq)) {
        if (barrier.sequence >= doc.stock_event_seq) reject('Un comptage ou une régularisation a eu lieu après ce mouvement : utilisez une nouvelle régularisation.');
      } else {
        const correction = Date.parse(barrier.date || '');
        if (!Number.isFinite(created) || !Number.isFinite(correction) || correction >= created) reject('Un comptage ou une régularisation ultérieure ne permet pas cette annulation.');
      }
    }
    const before = number(state.stock_actuel, 'Stock actuel');
    const delta = cancellationDelta(doc);
    const after = round(before + delta);
    if (after < 0 || !Number.isFinite(after)) reject('Annulation impossible : stock insuffisant.');
    return {state,doc,before,after,delta};
  }

  function verifyHistory(saved, movement) {
    stockConflict(saved);
    const fields = ['stock_transaction_id','compte_operateur','axe1','magasin','type_mouvement',
      'stock_event_seq','stock_avant','stock_apres','quantité_consommee','quantite_receptionnee','ecart_stock'];
    if (!saved || codeOf(saved.code_produit)!==codeOf(movement.code_produit) ||
      fields.some(key=>saved[key]!==movement[key])) reject('Journal de mouvement incohérent : intervention Admin requise.');
  }
  function verifyReplay(saved, operation) {
    stockConflict(saved);
    const record = operation.record, type = record.type_mouvement;
    const qty = type==='sortie' ? saved.quantité_consommee : type==='entree' ? saved.quantite_receptionnee : saved.stock_apres;
    if (saved.stock_transaction_id!==operation.id || codeOf(saved.code_produit)!==codeOf(record.code_produit) ||
      ['compte_operateur','axe1','magasin','type_mouvement','date_sortie'].some(key=>saved[key]!==record[key]) ||
      qty!==Number(operation.quantity)) reject('Identifiant de mouvement réutilisé : intervention Admin requise.');
  }

  function createEngine(db) {
    async function readState(code) {
      const state = await getOrNull(db, stateId(code));
      stockConflict(state);
      return state;
    }
    async function persistHistory(movement) {
      const existing = await getOrNull(db, movement._id);
      if (existing) {
        verifyHistory(existing,movement);
        return existing;
      }
      try { await db.put(movement); }
      catch (error) {
        if (!isConflict(error)) throw error;
        const saved = await getOrNull(db, movement._id);
        verifyHistory(saved,movement);
      }
      return movement;
    }
    async function settle(code) {
      for (let attempt=0; attempt<RETRIES; attempt++) {
        const state = await readState(code);
        if (!state?.pending_movement) return state;
        // La mise à jour du stock et ce marqueur sont atomiques. Le journal est
        // reconstitué avant toute nouvelle écriture, même après un arrêt brutal.
        const pending=state.pending_movement;
        if(!pending._id?.startsWith(MOVEMENT_PREFIX)||pending.stock_transaction_id!==pending._id||
          codeOf(pending.code_produit)!==codeOf(state.code_produit)||pending.stock_event_seq!==state.stock_event_seq||
          pending.stock_apres!==state.stock_actuel)reject('Journal de reprise incohérent : intervention Admin requise.');
        await persistHistory(pending);
        const next = {...state};
        delete next.pending_movement;
        try { await db.put(next); }
        catch (error) { if (!isConflict(error)) throw error; }
      }
      throw Error('Stock occupé : réessayez dans quelques instants.');
    }
    async function historical(code) {
      const rows = await db.allDocs({include_docs:true, conflicts:true});
      return rows.rows.map(row=>row.doc).filter(doc=>doc && !isStockState(doc) && doc.type !== 'bobine' && doc.axe1 !== 'BOB329' && !String(doc._id).startsWith('_design') && codeOf(doc.code_produit || doc.codeproduit)===codeOf(code));
    }
    async function initialState(operation) {
      const code = operation.record.code_produit;
      const history = await historical(code);
      // Un autre terminal a pu initialiser le produit pendant la lecture de l'historique.
      if(await readState(code)) return null;
      if(operation.expected?.rev) reject('État de référence absent alors que le cache en contient un : contactez Admin.');
      // Un historique version 2 sans état n'est pas réinitialisable automatiquement.
      if (history.some(doc=>doc.stock_transaction_id)) reject('État de stock manquant malgré un historique : intervention Admin requise.');
      const latest = history.sort((a,b)=>movementTime(b)-movementTime(a))[0];
      if (latest) stockConflict(latest);
      const initial = operation.initial || {};
      return {
        _id:stateId(code), type:'stock_state', code_produit:code,
        stock_actuel:number(latest ? latest.stock_actuel ?? latest.stock_apres : initial.before,'Stock initial'),
        stock_min:number(latest?.stock_min ?? initial.min,'Seuil minimum'),
        stock_max:number(latest?.stock_max ?? initial.max,'Seuil maximum')
      };
    }
    async function commitMovement(operation) {
      validateMovement(operation);
      const code = operation.record.code_produit;
      for (let attempt=0; attempt<RETRIES; attempt++) {
        const state = await settle(code);
        // Lecture du journal APRÈS celle de l'état : si une opération concurrente
        // vient d'être appliquée, son CAS rendra notre révision obsolète.
        const existing = await getOrNull(db, operation.id);
        if (existing) {
          verifyReplay(existing,operation);
          const confirmed = state && seq(state)>=existing.stock_event_seq ? state : await settle(code);
          if (!confirmed || seq(confirmed)<existing.stock_event_seq) reject('État manquant ou incohérent : intervention Admin requise.');
          return {record:existing,state:confirmed,replayed:true};
        }
        const baseline = state || await initialState(operation);
        if(!baseline)continue;
        let calculated;
        try { calculated = calculateMovement(operation, baseline); }
        catch (error) {
          if (error.blocked) error.safeToDiscard = true;
          throw error;
        }
        const {next,result} = calculated;
        try { await db.put(next); }
        catch (error) { if (isConflict(error)) continue; throw error; }
        // Si cette étape échoue, l'identifiant conservé dans la file et le
        // marqueur distant permettent de terminer sans doubler le mouvement.
        const settled = await settle(code);
        const saved = await getOrNull(db,operation.id);
        verifyHistory(saved,result);
        if (!settled || seq(settled)<result.stock_event_seq) reject('État de référence incohérent : intervention Admin requise.');
        return {record:saved,state:settled,replayed:false};
      }
      throw Error('Plusieurs modifications simultanées : la saisie reste en attente.');
    }
    async function canDiscard(operation) {
      // Appelé sous le verrou local de la file. Le journal et le marqueur
      // d'un enregistrement potentiellement réussi sont vérifiés avant retrait.
      await settle(operation.record.code_produit);
      return !(await getOrNull(db,operation.id));
    }
    async function prepareCancellation(id) {
      const doc = await getOrNull(db,id);
      if (!doc) reject('Mouvement introuvable.');
      const code = doc.code_produit || doc.codeproduit;
      const state = await settle(code);
      // Les régularisations historiques n'avaient pas toutes un marqueur dans l'état.
      const history = await historical(code);
      const legacy = history.filter(d=>d.type_mouvement==='regularisation' && !Number.isSafeInteger(d.stock_event_seq))
        .map(d=>({id:d._id,date:d.created_at || d._id}));
      return cancellationPlan(state,doc,legacy);
    }
    async function commitCancellation(plan, reason, account) {
      if (!String(reason || '').trim()) reject('Motif obligatoire.');
      const fresh = await prepareCancellation(plan.doc._id);
      if (fresh.state._rev !== plan.state._rev || fresh.doc._rev !== plan.doc._rev) reject('Stock ou mouvement modifié : rechargez et confirmez de nouveau.');
      const date = new Date().toISOString();
      const eventSeq = seq(fresh.state)+1;
      const next = {...fresh.state, stock_actuel:fresh.after, stock_event_seq:eventSeq, updated_at:date,
        annulations:{...fresh.state.annulations,[fresh.doc._id]:{delta:fresh.delta,stock_avant:fresh.before,stock_apres:fresh.after,motif:reason.trim(),compte:account,date,stock_event_seq:eventSeq}}};
      if (fresh.doc.type_mouvement==='regularisation') next.last_stock_correction={id:'annulation:'+fresh.doc._id,date,sequence:eventSeq,type:'annulation_regularisation'};
      await db.put(next);
      return next;
    }
    async function inventory(code, expectedRev, physical, reason, account, id = newId()) {
      if (account !== 'Admin') reject('Inventaire réservé à Admin.');
      if (!String(reason || '').trim()) reject('Motif obligatoire.');
      const state = await settle(code);
      if (!state || state._rev !== expectedRev) reject('Stock modifié depuis le comptage : rechargez et recomptez.');
      const before = number(state.stock_actuel,'Stock actuel');
      const after = number(physical,'Stock physique');
      const date = new Date().toISOString(), eventSeq=seq(state)+1;
      const next = {...state,stock_actuel:after,stock_event_seq:eventSeq,updated_at:date,
        last_stock_correction:{id,date,sequence:eventSeq,type:'inventaire'},
        inventaires:{...state.inventaires,[id]:{date,stock_avant:before,stock_apres:after,ecart:round(after-before),motif:reason.trim(),compte:account,stock_event_seq:eventSeq}}};
      await db.put(next);
      return next;
    }
    async function updateMetadata(code, expectedRev, change, retry = false) {
      for (let attempt=0; attempt<RETRIES; attempt++) {
        const state=await settle(code);
        if (!state || (expectedRev && state._rev!==expectedRev)) reject('Stock ou suivi modifié : rechargez.');
        const demandes_achat=change(state);
        try { return await db.put({...state,demandes_achat}); }
        catch(error) { if (!retry || !isConflict(error)) throw error; }
      }
      throw Error('Suivi occupé : nouvelle tentative nécessaire.');
    }
    return Object.freeze({readState,settle,commitMovement,canDiscard,prepareCancellation,commitCancellation,inventory,updateMetadata});
  }
  return Object.freeze({STATE_PREFIX,MOVEMENT_PREFIX,stateId,isStockState,pushFilter,newId,createdTime,movementTime,StockRefusal,calculateMovement,cancellationPlan,createEngine});
});
