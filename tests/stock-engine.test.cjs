const test=require('node:test');
const assert=require('node:assert/strict');
const S=require('../js/stock-engine.js');
const Q=require('../js/stock-queue.js');

// In-memory CouchDB substitute: atomic per-document comparison of _rev,
// explicit 409 conflicts, and configurable failures before/after commit.
// A real CouchDB integration test remains required before main deployment.
class MVCC {
  constructor(docs=[]){this.docs=new Map(docs.map(doc=>[doc._id,structuredClone(doc)]));this.rev=0;this.conflicts=0;this.fail=null;}
  async get(id){const doc=this.docs.get(id);if(!doc)throw Object.assign(Error('Missing'),{status:404});return structuredClone(doc);}
  async allDocs(){return {rows:[...this.docs.values()].map(doc=>({doc:structuredClone(doc)}))};}
  async put(doc){
    if(this.fail?.(doc,'before'))throw Error('Network interrupted');
    const old=this.docs.get(doc._id);
    if((old&&old._rev!==doc._rev)||(!old&&doc._rev)){this.conflicts++;throw Object.assign(Error('Conflict'),{status:409});}
    const rev=String(++this.rev)+'-test';
    this.docs.set(doc._id,structuredClone({...doc,_rev:rev}));
    if(this.fail?.(doc,'after'))throw Error('Acknowledgement lost');
    return {ok:true,id:doc._id,rev};
  }
  async remove(doc){const old=await this.get(doc._id);if(doc._rev!==old._rev)throw Object.assign(Error('Conflict'),{status:409});this.docs.delete(doc._id);return {ok:true};}
}
const account='SCT=E370329', code='999999';
const original={_id:S.stateId(code),_rev:'0-seed',type:'stock_state',code_produit:code,stock_actuel:100,stock_min:10,stock_max:150};
const snapshot=state=>({before:state.stock_actuel,min:state.stock_min,max:state.stock_max,rev:state._rev,sequence:state.stock_event_seq??null});
function op(quantity,type='sortie',state=original,other={}){
  const id=S.newId();
  return {id,quantity,expected:snapshot(state),initial:{before:state.stock_actuel,min:state.stock_min,max:state.stock_max},
    record:{_id:id,code_produit:code,date_sortie:new Date().toISOString(),compte_operateur:account,axe1:account,axe2:'SUP=SEMPQRLER',magasin:'ER-MG',unites:'kg',type_mouvement:type,remarques:type==='regularisation'?'Comptage physique':'',stock_min:state.stock_min,stock_max:state.stock_max,photos:[]},...other};
}
const stateOf=db=>db.get(original._id);
const history=db=>[...db.docs.values()].filter(doc=>doc.stock_transaction_id);
test('Deux postes : sorties simultanées 20 et 30 à partir de 100 = 50',async()=>{
  const db=new MVCC([original]);
  const a=S.createEngine(db),b=S.createEngine(db);
  const completed=await Promise.all([a.commitMovement(op(20)),b.commitMovement(op(30))]);
  assert.equal((await stateOf(db)).stock_actuel,50);
  assert.equal(history(db).length,2);
  assert.deepEqual(completed.map(x=>x.record.stock_event_seq).sort(),[1,2]);
  assert.ok(db.conflicts>0);
});
test('Deux sorties concurrentes ne peuvent pas rendre le stock négatif',async()=>{
  const db=new MVCC([original]);const a=S.createEngine(db),b=S.createEngine(db);
  const result=await Promise.allSettled([a.commitMovement(op(80)),b.commitMovement(op(80))]);
  assert.equal(result.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(result.filter(x=>x.status==='rejected'&&x.reason.blocked).length,1);
  assert.equal((await stateOf(db)).stock_actuel,20);
  assert.equal(history(db).length,1);
});
test('Entrée et sortie simultanées conservent leurs deltas et les axes CSV',async()=>{
  const db=new MVCC([original]);const engine=S.createEngine(db);
  const results=await Promise.all([engine.commitMovement(op(12,'entree')),engine.commitMovement(op(20))]);
  assert.equal((await stateOf(db)).stock_actuel,92);
  assert.equal(results[0].record.quantite_receptionnee,12);
  assert.equal(results[0].record.quantité_consommee,0);
  assert.equal(results[1].record.axe2,'SUP=SEMPQRLER');
});
test('Même mouvement soumis en parallèle = une seule écriture de stock',async()=>{
  const db=new MVCC([original]);const operation=op(20);
  await Promise.all([S.createEngine(db).commitMovement(operation),S.createEngine(db).commitMovement(operation)]);
  assert.equal((await stateOf(db)).stock_actuel,80);
  assert.equal(history(db).length,1);
});
test('Panne après validation du stock mais avant journal : reprise exactement une fois',async()=>{
  const db=new MVCC([original]);const engine=S.createEngine(db);const operation=op(20);
  db.fail=(doc,when)=>when==='before'&&doc._id===operation.id;
  await assert.rejects(engine.commitMovement(operation),/interrupted/);
  assert.equal((await stateOf(db)).stock_actuel,80);
  assert.equal((await stateOf(db)).pending_movement._id,operation.id);
  assert.equal(history(db).length,0);
  db.fail=null;
  const replay=await S.createEngine(db).commitMovement(operation);
  assert.equal(replay.replayed,true);
  assert.equal((await stateOf(db)).stock_actuel,80);
  assert.equal((await stateOf(db)).pending_movement,undefined);
  assert.equal(history(db).length,1);
});
test('Réponse réseau perdue après CAS, puis nouvelle tentative : aucun doublon',async()=>{
  const db=new MVCC([original]);const engine=S.createEngine(db);const operation=op(20);
  db.fail=(doc,when)=>when==='after'&&doc.pending_movement?._id===operation.id;
  await assert.rejects(engine.commitMovement(operation),/Acknowledgement lost/);
  db.fail=null;
  await engine.commitMovement(operation);
  assert.equal((await stateOf(db)).stock_actuel,80);
  assert.equal(history(db).length,1);
});
test('Panne lors de l’effacement du marqueur : journal déjà présent, pas de double mouvement',async()=>{
  const db=new MVCC([original]);const engine=S.createEngine(db);const operation=op(35);
  db.fail=(doc,when)=>when==='before'&&doc._id===original._id&&!doc.pending_movement;
  await assert.rejects(engine.commitMovement(operation),/interrupted/);
  assert.equal(history(db).length,1);
  db.fail=null;
  await engine.commitMovement(operation);
  assert.equal((await stateOf(db)).stock_actuel,65);
  assert.equal(history(db).length,1);
});
test('Initialisation simultanée d’un nouveau produit : une seule base initiale',async()=>{
  const db=new MVCC();const initial={...original,_rev:null};
  await Promise.all([S.createEngine(db).commitMovement(op(20,'sortie',initial)),S.createEngine(db).commitMovement(op(30,'sortie',initial))]);
  assert.equal((await stateOf(db)).stock_actuel,50);
  assert.equal(history(db).length,2);
});
test('État historique absent : reprise depuis le dernier mouvement, pas depuis une valeur saisie',async()=>{
  const legacy={_id:'2026-01-01T10:00:00.000Z',code_produit:code,stock_actuel:75,stock_min:8,stock_max:120,axe1:account};
  const db=new MVCC([legacy]);
  await S.createEngine(db).commitMovement(op(5,'sortie',{...original,_rev:null}));
  assert.equal((await stateOf(db)).stock_actuel,70);
  assert.equal((await stateOf(db)).stock_min,8);
});
test('Un état déjà connu mais absent de CouchDB est bloqué au lieu d’être recréé',async()=>{
  const db=new MVCC();
  await assert.rejects(S.createEngine(db).commitMovement(op(5)),/État de référence absent/);
  assert.equal(db.docs.size,0);
});
test('Seuils Admin conservés même avec un mouvement provenant d’un cache ancien',async()=>{
  const db=new MVCC([{...original,stock_min:20,stock_max:200}]);const engine=S.createEngine(db);
  const result=await engine.commitMovement(op(10));
  assert.equal(result.record.stock_min,20);assert.equal(result.record.stock_max,200);
  const bad=op(1);bad.changeThresholds=true;bad.record.stock_min=90;
  await assert.rejects(engine.commitMovement(bad),/interdite/);
});
test('Comptage physique obsolète refusé même si la quantité finale redevient identique',async()=>{
  const db=new MVCC([original]);const engine=S.createEngine(db);
  const first=await engine.commitMovement(op(10));
  const pending=op(85,'regularisation',first.state);
  await engine.commitMovement(op(15,'entree',first.state));
  const middle=await stateOf(db);await engine.commitMovement(op(15,'sortie',middle));
  assert.equal((await stateOf(db)).stock_actuel,90);
  await assert.rejects(engine.commitMovement(pending),/obsolète/);
  assert.equal((await stateOf(db)).stock_actuel,90);
});
test('Annulation normale une seule fois; seconde confirmation périmée refusée',async()=>{
  const db=new MVCC([original]);const engine=S.createEngine(db);
  const m=await engine.commitMovement(op(10));
  const one=await engine.prepareCancellation(m.record._id),two=await engine.prepareCancellation(m.record._id);
  await engine.commitCancellation(one,'Erreur saisie','Admin');
  await assert.rejects(engine.commitCancellation(two,'Erreur saisie','Admin'),/déjà annulé/);
  assert.equal((await stateOf(db)).stock_actuel,100);
});
test('Impossible d’annuler une sortie antérieure à une régularisation ou un inventaire',async()=>{
  for(const type of ['regularisation','inventaire']){
    const db=new MVCC([original]);const engine=S.createEngine(db);const m=await engine.commitMovement(op(20));
    if(type==='regularisation')await engine.commitMovement(op(55,'regularisation',m.state));
    else await engine.inventory(code,m.state._rev,55,'Comptage','Admin','inventaire-test');
    await assert.rejects(engine.prepareCancellation(m.record._id),/comptage|régularisation/);
    assert.equal((await stateOf(db)).stock_actuel,55);
  }
});
test('Les anciennes régularisations sans numéro de séquence protègent aussi les mouvements antérieurs',async()=>{
  const old={_id:'2026-01-01T10:00:00.000Z',type_mouvement:'sortie',axe1:account,code_produit:code,quantité_consommee:5};
  const correction={_id:'2026-02-01T10:00:00.000Z',type_mouvement:'regularisation',axe1:account,code_produit:code,ecart_stock:10};
  const db=new MVCC([original,old,correction]);
  await assert.rejects(S.createEngine(db).prepareCancellation(old._id),/ultérieure/);
});
test('Inventaire et annulation ne peuvent pas appliquer un résultat confirmé sur une révision périmée',async()=>{
  const db=new MVCC([original]);const engine=S.createEngine(db);const m=await engine.commitMovement(op(10));
  const plan=await engine.prepareCancellation(m.record._id);
  await engine.commitMovement(op(5,'sortie',m.state));
  await assert.rejects(engine.commitCancellation(plan,'Erreur','Admin'),/modifié/);
  await assert.rejects(engine.inventory(code,m.state._rev,42,'Comptage','Admin'),/modifié/);
  assert.equal((await stateOf(db)).stock_actuel,85);
});
test('Une entrée affectée à une commande ne peut être annulée silencieusement',async()=>{
  const db=new MVCC([original]);const engine=S.createEngine(db);const m=await engine.commitMovement(op(10,'entree'));
  await engine.updateMetadata(code,m.state._rev,()=>({test:{entrees:[m.record._id],quantite:10,recu:10}}));
  await assert.rejects(engine.prepareCancellation(m.record._id),/demande d’achat/);
  assert.equal((await stateOf(db)).stock_actuel,110);
});
test('Suivi et stock concomitants préservent les deux données',async()=>{
  const db=new MVCC([original]);const engine=S.createEngine(db);
  await Promise.all([engine.commitMovement(op(20)),engine.updateMetadata(code,null,state=>({...state.demandes_achat,test:{quantite:12}}),true)]);
  const state=await stateOf(db);
  assert.equal(state.stock_actuel,80);assert.equal(state.demandes_achat.test.quantite,12);
});
test('Conflit de révisions existant : refus sans écriture ; pas de push des états ou journaux v2',async()=>{
  const db=new MVCC([{...original,_conflicts:['1-losing']}]);
  await assert.rejects(S.createEngine(db).commitMovement(op(10)),/Conflit/);
  assert.equal(history(db).length,0);
  assert.equal(S.pushFilter(original),false);
  assert.equal(S.pushFilter({_id:S.stateId(code),_deleted:true}),false);
  assert.equal(S.pushFilter({_id:S.newId(),_deleted:true}),false);
  assert.equal(S.pushFilter({_id:'2026-01-01T10:00:00.000Z',type:'bobine'}),true);
});
test('File durable hors ligne, isolée par compte, puis validée à la reconnexion',async()=>{
  const db=new MVCC([original]),outbox=new MVCC();let active=account,online=false;
  const setup=()=>Q.createQueue(outbox,{getAccount:()=>active,getEngine:async()=>online?S.createEngine(db):null});
  let queue=setup();await queue.enqueue(op(20));await queue.flush();
  assert.equal((await stateOf(db)).stock_actuel,100);assert.equal((await queue.list()).length,1);
  queue=setup();active='SCT=E760329';online=true;await queue.flush();assert.equal((await queue.list()).length,0);
  assert.equal((await stateOf(db)).stock_actuel,100);
  active=account;await queue.flush();
  assert.equal((await stateOf(db)).stock_actuel,80);assert.equal((await queue.list()).length,0);
});
test('Saisie refusée reste dans la file et est abandonnable seulement après contrôle distant',async()=>{
  const db=new MVCC([original]),outbox=new MVCC();const engine=S.createEngine(db);
  const queue=Q.createQueue(outbox,{getAccount:()=>account,getEngine:async()=>engine,withLock:fn=>fn()});
  const operation=op(110);
  await queue.enqueue(operation);await queue.flush();
  const [blocked]=await queue.list();assert.equal(blocked.status,'blocked');assert.equal(blocked.discardable,true);
  await queue.discard(operation.id);assert.equal((await queue.list()).length,0);assert.equal((await stateOf(db)).stock_actuel,100);
});
test('Erreur incertaine après validation conserve la saisie; reprise sans resaisir',async()=>{
  const db=new MVCC([original]),outbox=new MVCC();const engine=S.createEngine(db);
  const queue=Q.createQueue(outbox,{getAccount:()=>account,getEngine:async()=>engine,withLock:fn=>fn()});
  const operation=op(30);await queue.enqueue(operation);db.fail=(doc,phase)=>phase==='after'&&doc.pending_movement?._id===operation.id;
  await queue.flush();const [pending]=await queue.list();assert.equal(pending.status,'queued');assert.equal(pending.discardable,false);
  await assert.rejects(queue.discard(operation.id),/non abandonnable/);
  db.fail=null;await queue.flush();assert.equal((await queue.list()).length,0);assert.equal((await stateOf(db)).stock_actuel,70);
});
test('Identifiant déjà validé : une autre quantité ou un autre compte est refusé',async()=>{
  const db=new MVCC([original]);const engine=S.createEngine(db);const operation=op(20);
  await engine.commitMovement(operation);
  await assert.rejects(engine.commitMovement({...operation,quantity:30}),/réutilisé/);
  await assert.rejects(engine.commitMovement({...operation,record:{...operation.record,compte_operateur:'SCT=E760329'}}),/réutilisé/);
  assert.equal((await stateOf(db)).stock_actuel,80);assert.equal(history(db).length,1);
});
test('Un journal déjà écrit mais incompatible ne peut pas effacer le marqueur de reprise',async()=>{
  const db=new MVCC([original]);const engine=S.createEngine(db);const operation=op(20);
  db.fail=(doc,when)=>when==='before'&&doc._id===operation.id;
  await assert.rejects(engine.commitMovement(operation),/interrupted/);
  const marker=(await stateOf(db)).pending_movement;
  db.fail=null;
  await db.put({...marker,stock_avant:900});
  await assert.rejects(engine.commitMovement(operation),/incohérent/);
  assert.equal((await stateOf(db)).pending_movement._id,operation.id);
  assert.equal((await stateOf(db)).stock_actuel,80);
});
