/* File d'attente locale durable, jamais répliquée. Un identifiant reste stable
   jusqu'à confirmation distante de l'état ET du journal. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.StockerQueue = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';
  function createQueue(db, {getEngine,getAccount,withLock,notify=()=>{}}) {
    let flight = null;
    const runLocked = withLock || (fn => fn());
    async function list() {
      const account = getAccount();
      const result = await db.allDocs({include_docs:true});
      return result.rows.map(row=>row.doc).filter(doc=>doc && doc.account===account).sort((a,b)=>a.queued_at.localeCompare(b.queued_at)||a._id.localeCompare(b._id));
    }
    async function enqueue(operation) {
      const account=getAccount();
      if (!account || operation.record.compte_operateur!==account) throw Error('Compte opérateur invalide.');
      await db.put({_id:operation.id,account,queued_at:new Date().toISOString(),status:'queued',operation});
      await notify();
    }
    async function update(doc,values) {
      try { await db.put({...doc,...values}); }
      catch (error) { if (error?.status!==409 && error?.status!==404) throw error; }
    }
    async function remove(doc) {
      try { await db.remove(doc); }
      catch (error) { if (error?.status!==409 && error?.status!==404) throw error; }
    }
    function flush({retryBlocked=false}={}) {
      if (flight) return flight;
      flight = Promise.resolve().then(()=>runLocked(async()=>{
        const account=getAccount();
        const completed=[];
        if (!account) return completed;
        const pending=await list();
        if (!pending.some(doc=>doc.status!=='blocked'||retryBlocked)) return completed;
        for (const doc of pending) {
          if (getAccount()!==account) break;
          if (doc.status==='blocked'&&!retryBlocked) continue;
          const engine=await getEngine();
          if (!engine||getAccount()!==account) break;
          try {
            const result=await engine.commitMovement(doc.operation);
            await remove(doc);
            completed.push(result);
          } catch(error) {
            // Les refus métier restent visibles ; une panne/expiration ne vaut
            // jamais preuve de non-enregistrement côté CouchDB.
            await update(doc,{status:error.blocked?'blocked':'queued',error:error.message||'Confirmation impossible',discardable:!!error.safeToDiscard});
            if (!error.blocked) break;
          }
        }
        return completed;
      })).finally(async()=>{flight=null;await notify();});
      return flight;
    }
    async function discard(id) {
      if (!withLock) throw Error('Abandon indisponible sur ce navigateur. Contactez Admin.');
      return runLocked(async()=>{
        const doc=await db.get(id);
        if(doc.account!==getAccount()||doc.status!=='blocked'||!doc.discardable) throw Error('Saisie non abandonnable : son enregistrement distant pourrait être en cours.');
        const engine=await getEngine();
        if (!engine || !await engine.canDiscard(doc.operation)) throw Error('Vérification distante impossible ou mouvement déjà enregistré. Réessayez la synchronisation.');
        await remove(doc);
        await notify();
      });
    }
    return Object.freeze({list,enqueue,flush,discard});
  }
  function attach({localDbName,getAccount,getEngine,onCommitted=async()=>{},onError=console.error}) {
    const db=new PouchDB(localDbName+'_outbox_v2');
    const panel=document.getElementById('stockQueuePanel');
    const summary=document.getElementById('stockQueueSummary');
    const rows=document.getElementById('stockQueueRows');
    const retry=document.getElementById('stockQueueRetry');
    const lock=typeof navigator.locks?.request==='function' ? fn=>navigator.locks.request(localDbName+'-stock-outbox',fn) : null;
    let queue;
    let renderSequence=0;
    async function render() {
      if (!panel) return;
      const sequence=++renderSequence;
      const docs=await queue.list();
      if(sequence!==renderSequence)return;
      panel.hidden=!docs.length;
      summary.textContent=docs.length+' mouvement(s) en attente — pas encore confirmés dans le stock de référence.';
      rows.replaceChildren();
      for(const doc of docs) {
        const row=document.createElement('li');
        const op=doc.operation;const type={sortie:'Sortie',entree:'Entrée',regularisation:'Régularisation'}[op.record.type_mouvement]||'Mouvement';
        const label=document.createElement('strong');label.textContent=type+' · '+op.record.code_produit+' · '+op.quantity+' '+(op.record.unites||'');row.append(label);
        const info=document.createElement('p');info.textContent=(doc.status==='blocked'?'À contrôler : ':'En attente : ')+(doc.error||'validation dès reconnexion.');row.append(info);
        if(doc.status==='blocked'&&doc.discardable&&lock) {
          const discard=document.createElement('button');discard.type='button';discard.textContent='Abandonner la saisie refusée';
          discard.addEventListener('click',async()=>{if(!confirm('Abandonner uniquement cette saisie refusée ? Le stock confirmé ne sera pas modifié.'))return;try{await queue.discard(doc._id);}catch(error){alert(error.message);}});
          row.append(discard);
        }
        rows.append(row);
      }
    }
    queue=createQueue(db,{getAccount,getEngine,withLock:lock,notify:()=>render().catch(onError)});
    async function flush(retryBlocked=false) {
      if (retry) retry.disabled=true;
      try {
        const completed=await queue.flush({retryBlocked});
        if(completed.length) await onCommitted(completed);
        return completed;
      } catch(error){onError(error);return [];}
      finally {if(retry)retry.disabled=false;}
    }
    retry?.addEventListener('click',()=>flush(true));
    window.addEventListener('online',()=>flush(false));
    // Un retour de CouchDB peut se produire sans événement réseau du navigateur.
    const timer=setInterval(()=>{if(document.visibilityState!=='hidden')flush(false);},30000);
    window.addEventListener('pagehide',()=>clearInterval(timer),{once:true});
    render().catch(onError);
    flush(false);
    return Object.freeze({queue,flush,render});
  }
  return Object.freeze({createQueue,attach});
});
