// Interface métier : le serveur CouchDB reste l'autorité pour les accès aux données.
(() => {
  const ADMIN = 'Admin';
  const PAPER = 'SCT=E762329';
  const PURCHASES = 'SCT=E760329';
  const BOBINES = 'BOB329';
  const companyAccounts = new Set([
    'SCT=E260329','SCT=E272329','SCT=E370329','SCT=E382329','SCT=E390329',
    'SCT=E500329','SCT=E730329','SCT=E736329','SCT=E760329','SCT=E762329',
    'SCT=E772329','SCT=E860329','SCT=E359329'
  ]);
  const isKnown = account => account === ADMIN || account === BOBINES || companyAccounts.has(account);
  const isAdmin = account => account === ADMIN;
  const isBobines = account => account === BOBINES;
  const isStandardAccount = account => isAdmin(account) || companyAccounts.has(account);
  const canChooseService = account => isAdmin(account) || account === PAPER;
  const canView = (account, doc) => {
    if (!isKnown(account) || !doc || doc.type === 'stock_state' || String(doc._id || '').startsWith('_design')) return false;
    if (isAdmin(account)) return true;
    if (doc.axe1 === BOBINES || doc.type === 'bobine') return isBobines(account);
    return doc.axe1 === account || (account === PAPER && companyAccounts.has(doc.axe1));
  };
  const canModify = (account, doc) => canView(account, doc) && (isAdmin(account) || doc.axe1 === account);
  const canCancel = (account, doc) => canModify(account, doc) &&
    (doc.type_mouvement === 'regularisation' ? isAdmin(account) : [ADMIN, PURCHASES, PAPER].includes(account));
  const canSelectDestination = (account, destination) => isStandardAccount(account) &&
    (canChooseService(account) ? companyAccounts.has(destination) || (isAdmin(account) && destination === ADMIN) : destination === account);

  window.StockerPermissions = Object.freeze({
    isKnown, isAdmin, isBobines, isStandardAccount, canChooseService, canView, canModify, canCancel, canSelectDestination,
    canPurchase: isAdmin, canInventory: isAdmin, canEditThresholds: isAdmin
  });
})();
