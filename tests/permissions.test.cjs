const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const src = file => fs.readFileSync(path.join(__dirname, '..', 'js', file), 'utf8');
const env = {window:{}};
vm.runInNewContext(src('permissions.js'), env);
const p = env.window.StockerPermissions;
const A = 'Admin', M = 'SCT=E762329', S = 'SCT=E370329', P = 'SCT=E760329', B = 'BOB329';
const movement = {axe1:S, type_mouvement:'sortie'};
const bobine = {axe1:B, type:'bobine'};
test('Les achats, inventaires et seuils sont exclusivement Admin', () => {
  for (const id of [M,S,P,B,null,'admin','inconnu']) {
    assert.equal(p.canPurchase(id), false);
    assert.equal(p.canInventory(id), false);
    assert.equal(p.canEditThresholds(id), false);
  }
  assert.equal(p.canPurchase(A), true);
  assert.equal(p.canInventory(A), true);
  assert.equal(p.canEditThresholds(A), true);
});
test('Consultation et modification par compte', () => {
  assert.equal(p.canView(S,movement), true);
  assert.equal(p.canView(P,movement), false);
  assert.equal(p.canView(M,movement), true);
  assert.equal(p.canModify(M,movement), false);
  assert.equal(p.canView(M,bobine), false);
  assert.equal(p.canView(B,movement), false);
  assert.equal(p.canView(B,bobine), true);
  assert.equal(p.canView(A,bobine), true);
  assert.equal(p.canView(A,{type:'stock_state'}), false);
  assert.equal(p.canView(null,movement), false);
});
test('Destinations et séparation Bobines', () => {
  assert.equal(p.canSelectDestination(M,S), true);
  assert.equal(p.canSelectDestination(M,A), false);
  assert.equal(p.canSelectDestination(S,P), false);
  assert.equal(p.canSelectDestination(S,S), true);
  assert.equal(p.canSelectDestination(A,B), false);
  assert.equal(p.isStandardAccount(B), false);
  assert.equal(p.isBobines(B), true);
});
test('Annulation de régularisation réservée à Admin', () => {
  for (const id of [M,P,S,B]) assert.equal(p.canCancel(id,{axe1:id,type_mouvement:'regularisation'}),false);
  assert.equal(p.canCancel(A,{axe1:M,type_mouvement:'regularisation'}),true);
  assert.equal(p.canCancel(M,{axe1:M,type_mouvement:'sortie'}),true);
  assert.equal(p.canCancel(S,movement),false);
});
function storage(initial={}) {
  const values = new Map(Object.entries(initial));
  return {getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,String(v)),removeItem:k=>values.delete(k)};
}
function authEnv({testMode=false, remote='valid', age=0}={}) {
  const localStorage = storage({'stocker-auth-cache-v1':'ancien cache'});
  const sessionStorage = storage({currentAccount:A,currentServiceName:'Admin',authenticated:'true',authMode:'online',lastAuthAt:new Date(Date.now()-age).toISOString()});
  const location = {hostname:'fourcheerv.github.io',pathname:testMode?'/stocker/test/':'/stocker/',href:''};
  const e = {localStorage,sessionStorage,location,document:{addEventListener(){}},console:{warn(){},error(){}},AbortController,setTimeout,clearTimeout,window:{location},
    fetch:async()=>{if(remote==='down')throw Error('offline');return {ok:true,status:200,text:async()=>JSON.stringify({ok:true,userCtx:{name:remote==='valid'?A:S}})};}};
  vm.runInNewContext(src('auth.js'), e);
  return {...e,auth:e.window.StockerAuth};
}
test('Cache historique effacé uniquement en production; séparation des sessions test',async()=>{
  const prod = authEnv();
  assert.equal(prod.localStorage.getItem('stocker-auth-cache-v1'),null);
  assert.equal(prod.auth.getCachedCredentials,undefined);
  assert.equal((await prod.auth.login({id:A,name:'Admin'},'mot-de-passe')).success,true);
  assert.equal(prod.localStorage.getItem('stocker-auth-cache-v1'),null);
  const demo = authEnv({testMode:true});
  assert.equal(demo.localStorage.getItem('stocker-auth-cache-v1'),'ancien cache');
  await demo.auth.login({id:S,name:'Maintenance'},'test');
  demo.auth.clearClientSession();
  assert.equal(demo.sessionStorage.getItem('currentAccount'),A);
  assert.equal(demo.sessionStorage.getItem('stocker-test:currentAccount'),null);
});
test('Session hors ligne temporaire, non renouvelable et nouvelle connexion refusée',async()=>{
  const e = authEnv({remote:'down',age:60*60*1000});
  const timestamp = e.sessionStorage.getItem('lastAuthAt');
  assert.equal(await e.auth.ensureAuthenticatedSession(),true);
  assert.equal(e.auth.isOfflineSession(),true);
  assert.equal(e.sessionStorage.getItem('lastAuthAt'),timestamp);
  assert.equal(await e.auth.verifyOnlineSession(A),false);
  assert.equal((await e.auth.login({id:A,name:'Admin'},'test')).success,false);
  const expired=authEnv({remote:'down',age:9*60*60*1000});
  assert.equal(await expired.auth.ensureAuthenticatedSession(),false);
  assert.equal(expired.sessionStorage.getItem('authenticated'),null);
});
test('Contrôle de la véritable identité CouchDB simulée',async()=>{
  const e = authEnv({remote:'wrong'});
  assert.equal(await e.auth.verifyOnlineSession(A),false);
  assert.equal(await e.auth.ensureAuthenticatedSession(),false);
  const valid = authEnv();
  assert.equal(await valid.auth.verifyOnlineSession(A),true);
  assert.equal(await valid.auth.verifyOnlineSession(S),false);
});
test('Historique : contenu hostile traité comme du texte, champ achat absent pour services',()=>{
  let account=S;
  const w={location:{search:''},StockerPermissions:p,StockerAuth:{COUCHDB_BASE_URL:'https://test.invalid',localDbName:'test',getCurrentSession:()=>({accountId:account,isAuthenticated:true}),sessionStore:{getItem:()=>account}}};
  const dummy={addEventListener(){}};
  const e={window:w,URLSearchParams,PouchDB:class{},document:{addEventListener(){},getElementById:()=>dummy},console};
  vm.createContext(e);
  vm.runInContext(src('admin.js'),e);
  e.doc={axe1:S,magasin:'ER-MG',remarques:'</textarea><img src=x onerror=alert(1)>',designation:'" onclick="x',a_commander:'Oui'};
  const ordinary=vm.runInContext('generateEditFields(doc)',e);
  assert.ok(!ordinary.includes('a_commander'));
  assert.ok(!ordinary.includes('<img src=x'));
  assert.ok(ordinary.includes('&lt;/textarea&gt;'));
  assert.equal(vm.runInContext('safePhoto("data:image/svg+xml;base64,AAAA")',e),false);
  assert.equal(vm.runInContext('safePhoto("data:image/jpeg;base64,AAAA")',e),true);
  account=A;
  assert.ok(vm.runInContext('generateEditFields(doc)',e).includes('a_commander'));
});
