// Vérifier si le compte dans l'URL correspond au compte connecté
const urlParams = new URLSearchParams(window.location.search);
const urlAccount = urlParams.get('account');
const currentAccount = window.StockerAuth.sessionStore.getItem('currentAccount');
const permissions = window.StockerPermissions;
const stockEngine = window.StockerStock;
let stockQueue = null;
let stockReferenceWarning = "";
const accountId = () => window.StockerAuth.getCurrentSession().isAuthenticated ? window.StockerAuth.getCurrentSession().accountId : null;
const COUCHDB_BASE_URL = window.StockerAuth.COUCHDB_BASE_URL;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
}
function safePhoto(value) {
  return typeof value === 'string' && /^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(value);
}
async function requireOnlineAdmin() {
  const account = accountId();
  if (!permissions.isAdmin(account) || !(await window.StockerAuth.verifyOnlineSession(account))) {
    throw new Error('Cette fonction nécessite le compte Admin connecté en ligne.');
  }
}

const COUCHDB_DB_URL = `${COUCHDB_BASE_URL}/stocks`;

if (urlAccount && urlAccount !== currentAccount) {
  window.location.href = 'index.html';
}

// Configuration PouchDB
const localDB = new PouchDB(window.StockerAuth.localDbName);
let remoteDB = null;
let dataLoadFlight = null;
let dataLoadAgain = false;
const STOCK_STATE_PREFIX = "stock_state::";
let syncHandler = null;

// Variables globales
let allDocs = [];
let stockCalculationDocs = [];
let filteredDocs = [];
let currentPage = 1;
const itemsPerPage = 30;
let totalPages = 1;
let selectedDocs = new Set();
let editModalPhotos = []; // Photos temporaires pendant l'édition
let stockStateByCode = new Map();
let syncRefreshTimer = null;

function updateSyncStatus(state, message, titleOverride = null) {
  const banner = document.getElementById("syncStatusBanner");
  const title = document.getElementById("syncStatusTitle");
  const text = document.getElementById("syncStatusText");
  if (!banner || !text || !title) return;

  const isOfflineMode =
    typeof window !== "undefined" &&
    window.StockerAuth &&
    typeof window.StockerAuth.isOfflineSession === "function" &&
    window.StockerAuth.isOfflineSession();
  const isOfflineNetwork = typeof navigator !== "undefined" && navigator.onLine === false;

  banner.classList.remove("is-pending", "is-syncing", "is-ok", "is-warning", "is-error");
  banner.classList.add(state);
  title.textContent = titleOverride || (isOfflineMode || isOfflineNetwork ? "Mode local actif" : "Synchronisation CouchDB");
  text.textContent = message;
}

function scheduleAdminRefresh(delay = 400) {
  clearTimeout(syncRefreshTimer);
  syncRefreshTimer = window.setTimeout(() => {
    loadData();
  }, delay);
}

function clearClientSession() {
  window.StockerAuth.clearClientSession();
}

function setupRemoteDB() {
  if (window.StockerAuth.isTest) throw new Error('CouchDB désactivé en test');
  if (remoteDB) return remoteDB;

  remoteDB = new PouchDB(COUCHDB_DB_URL, {
    fetch: (url, options = {}) => {
      const requestOptions = options;
      requestOptions.credentials = "include";
      if (requestOptions.headers) {
        delete requestOptions.headers.Authorization;
      }
      return PouchDB.fetch(url, requestOptions);
    },
    skip_setup: true
  });

  return remoteDB;
}

async function getStockEngineForWrite() {
  const account=accountId();
  if(!permissions.isStandardAccount(account)) return null;
  if(!window.StockerAuth.isTest&&(navigator.onLine===false||!await window.StockerAuth.verifyOnlineSession(account)))return null;
  return stockEngine.createEngine(window.StockerAuth.isTest?localDB:setupRemoteDB());
}
async function requireStockEngine() {
  const engine=await getStockEngineForWrite();
  if(!engine)throw Error('Connexion CouchDB requise pour modifier un stock confirmé.');
  return engine;
}
async function refreshCommittedStock(results) {
  if(window.StockerAuth.isTest)return;
  const ids=[...new Set(results.flatMap(result=>[result.record._id,stockEngine.stateId(result.record.code_produit)]))];
  try {await localDB.replicate.from(setupRemoteDB(),{doc_ids:ids});}
  catch(error){console.warn('Journal confirmé à distance, cache local à actualiser.',error);}
}
async function handleSyncAuthError() {
  const restored = await window.StockerAuth.tryRestoreRemoteSession(window.StockerAuth.sessionStore.getItem("currentAccount"));
  if (!restored && navigator.onLine !== false) {
    alert("Session CouchDB expirée. Veuillez vous reconnecter.");
    await logout();
  }
  return restored;
}

async function startSync() {
  if (window.StockerAuth.isTest) return;
  if (syncHandler) return;

  updateSyncStatus("is-syncing", "Synchronisation initiale avec CouchDB en cours...");
  await window.StockerAuth.tryRestoreRemoteSession(window.StockerAuth.sessionStore.getItem("currentAccount"));

  try {
    await localDB.sync(setupRemoteDB(),{push:{filter:stockEngine.pushFilter}});
    updateSyncStatus("is-ok", "Synchronisation initiale terminee. Surveillance des changements active.");
    await loadData();
  } catch (error) {
    console.error("Erreur de synchronisation initiale :", error);
    const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;
    updateSyncStatus(
      isOffline ? "is-warning" : "is-error",
      isOffline
        ? "Mode local actif. Vous travaillez sur les donnees de cet appareil. La synchronisation avec CouchDB reprendra des que la connexion reviendra."
        : "La synchronisation initiale avec CouchDB a echoue. Nouvelle tentative automatique..."
    );

    if (error && (error.status === 401 || error.name === "unauthorized")) {
      const restored = await handleSyncAuthError();
      if (!restored) {
        return;
      }
    }
  }

  syncHandler = localDB.sync(setupRemoteDB(), { live: true, retry: true, push:{filter:stockEngine.pushFilter} })
    .on("active", () => {
      updateSyncStatus("is-syncing", "Synchronisation en cours avec CouchDB...");
    })
    .on("change", () => {
      updateSyncStatus("is-syncing", "Mise a jour des donnees en cours...");
      scheduleAdminRefresh();
    })
    .on("paused", (error) => {
      if (error) {
        updateSyncStatus("is-warning", "Synchronisation en pause. Reconnexion automatique en cours...");
        return;
      }

      const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;
      updateSyncStatus(
        isOffline ? "is-warning" : "is-ok",
        isOffline
          ? "Mode local actif. Vous travaillez sur les donnees de cet appareil. Les changements seront synchronises avec CouchDB des que possible."
          : "Toutes les donnees sont synchronisees avec CouchDB."
      );
    })
    .on("denied", (error) => {
      console.error("Synchronisation refusee :", error);
      updateSyncStatus("is-error", "Synchronisation refusee par CouchDB. Veuillez verifier vos droits.");
    })
    .on("error", async (error) => {
      console.error("Erreur de synchronisation :", error);
      const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;
      updateSyncStatus(
        isOffline ? "is-warning" : "is-error",
        isOffline
          ? "Mode local actif. CouchDB est actuellement indisponible. Les modifications restent enregistrees localement et seront synchronisees plus tard."
          : "Erreur de synchronisation avec CouchDB. Nouvelle tentative automatique..."
      );
      if (error && (error.status === 401 || error.name === "unauthorized")) {
        await handleSyncAuthError();
      }
    });
}

async function ensureAuthenticatedSession() {
  return window.StockerAuth.ensureAuthenticatedSession({ redirectTo: "login.html" });
}

// Gestionnaire de modales
const modalManager = {
  currentModal: null,

  openModal: function(content, isEdit = false) {
    this.closeCurrent();
    
    const modal = document.createElement('div');
    modal.className = 'modal stocker-modal';
    modal.id = isEdit ? 'editModal' : 'detailsModal';
    modal.innerHTML = content;
    
    document.body.appendChild(modal);
    this.currentModal = modal;
    modal.style.display = 'flex';

    return modal;
  },

  closeCurrent: function() {
    if (this.currentModal) {
      this.currentModal.remove();
      this.currentModal = null;
    }
  }
};

// Fonctions utilitaires pour la gestion des dates
// Fonction pour compresser les images (identique à app.js)
function compresserImage(file, callback) {
  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = (img.height / img.width) * 800;
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(callback, 'image/jpeg', 0.7);
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

function formatToDateTimeLocal(date) {
  if (!date) return '';
  
  const d = new Date(date);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hours = String(d.getHours()).padStart(2, '0');
  const minutes = String(d.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

function formatDateForDisplay(isoString) {
  if (!isoString) return '';
  
  const date = new Date(isoString);
  return date.toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function normalizeProductCode(code) {
  return String(code || "").trim().toLowerCase();
}

function parseNonNegativeNumber(value, fallback = 0) {
  if(value===null||value===undefined||value==="")return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return number;
}

function getStockStateDocId(code) {
  return `${STOCK_STATE_PREFIX}${normalizeProductCode(code)}`;
}

function isTrackedMagasin(magasin) {
  const normalizedMagasin = String(magasin || "").trim().toUpperCase();
  return normalizedMagasin === "ER-MP" || normalizedMagasin === "ER-MG";
}

function getStockStateForCode(code) {
  return stockStateByCode.get(normalizeProductCode(code)) || null;
}

function getResolvedStockValues(doc) {
  const stockState = getStockStateForCode(doc.code_produit || doc.codeproduit);

  return {
    stockActuel: parseNonNegativeNumber(
      stockState?.stock_actuel,
      getNumericValue(doc.stock_actuel, doc.stock_apres, 0) || 0
    ),
    stockMin: parseNonNegativeNumber(
      stockState?.stock_min,
      getNumericValue(doc.stock_min, 0) || 0
    ),
    stockMax: parseNonNegativeNumber(
      stockState?.stock_max,
      getNumericValue(doc.stock_max, 0) || 0
    )
  };
}

function setStockColumnVisibility(visible) {
  ["stockActuelHeader", "stockMinHeader", "stockMaxHeader", "stockCoverageHeader"].forEach((id) => {
    const element = document.getElementById(id);
    if (element) {
      element.style.display = visible ? "" : "none";
    }
  });
}

function isBobinesAccount() {
  return permissions.isBobines(accountId());
}

function setBobinesTableColumnsVisibility(hidden) {
  [
    'designationHeader',
    'unitesHeader',
    'aCommanderHeader',
    'magasinHeader',
    'axe2Header',
    'stockActuelHeader',
    'stockMinHeader',
    'stockMaxHeader',
    'stockCoverageHeader'
  ].forEach((id) => {
    const element = document.getElementById(id);
    if (element) {
      element.style.display = (hidden || (id === 'aCommanderHeader' && !canPurchase())) ? 'none' : '';
    }
  });
}

function setBobinesFilterVisibility(hidden) {
  ['commandeFilterContainer', 'magasinFilterContainer'].forEach((id) => {
    const element = document.getElementById(id);
    if (element) {
      element.style.display = (hidden || (id==='commandeFilterContainer' && !canPurchase())) ? 'none' : '';
    }
  });
}

// Initialisation
document.addEventListener("DOMContentLoaded", async () => {
  if (!(await ensureAuthenticatedSession()) || !checkAuth()) {
    return;
  }

  updateSyncStatus(
    typeof navigator !== "undefined" && navigator.onLine === false ? "is-warning" : "is-pending",
    typeof navigator !== "undefined" && navigator.onLine === false
      ? "Mode local actif. CouchDB est actuellement indisponible. Les modifications restent enregistrees localement et seront synchronisees plus tard."
      : "Connexion a CouchDB en cours..."
  );

  window.addEventListener("online", async () => {
    updateSyncStatus("is-pending", "Connexion retablie. Reconnexion a CouchDB et reprise de la synchronisation...");
    await window.StockerAuth.tryRestoreRemoteSession(window.StockerAuth.sessionStore.getItem("currentAccount"));
  });

  window.addEventListener("offline", () => {
    updateSyncStatus("is-warning", "Mode local actif. Vous consultez les donnees locales de cet appareil. La synchronisation avec CouchDB reprendra automatiquement plus tard.");
  });

  if (!window.StockerAuth.isTest) { setupRemoteDB(); await startSync(); }
  else updateSyncStatus('is-ok', 'Données locales uniquement', 'TEST — aucune synchronisation');

  const currentAccount = window.StockerAuth.sessionStore.getItem('currentAccount');
  const statsContainer = document.getElementById('statsContainer');
  const topProductsSection = document.getElementById('topProductsSection');
  if (permissions.isStandardAccount(currentAccount)) {
    stockQueue=window.StockerQueue.attach({localDbName:window.StockerAuth.localDbName,getAccount:accountId,
      getEngine:getStockEngineForWrite,onCommitted:async results=>{await refreshCommittedStock(results);await loadData();},
      onError:error=>{console.error('File de stock',error);updateSyncStatus('is-warning','File en attente : '+error.message);}});
  }

  // Bobines : cacher CSV/mail standard, afficher bouton Excel
  if (currentAccount === 'BOB329') {
    document.getElementById('exportBtn').style.display = 'none';
    document.getElementById('exportToDriveBtn').style.display = 'none';
    document.getElementById('exportXlsxBobinesBtn').style.display = '';
    if (statsContainer) {
      statsContainer.style.display = 'none';
    }
    if (topProductsSection) {
      topProductsSection.style.display = 'none';
    }
    setBobinesTableColumnsVisibility(true);
    setBobinesFilterVisibility(true);
  } else {
    // Afficher CSV/mail, cacher le bouton Excel bobines
    document.getElementById('exportBtn').style.display = '';
    document.getElementById('exportToDriveBtn').style.display = '';
    document.getElementById('exportXlsxBobinesBtn').style.display = 'none';
    if (statsContainer) {
      statsContainer.style.display = '';
    }
    if (topProductsSection) {
      topProductsSection.style.display = '';
    }
    setBobinesTableColumnsVisibility(false);
    setBobinesFilterVisibility(false);
  }
  document.getElementById('dateFilter').value = formatToDateTimeLocal(new Date()).slice(0, 10);
  initAdmin();
});

function initAdmin() {
  if (!checkAuth()) return;
  setupEventListeners();

  const currentAccount = window.StockerAuth.sessionStore.getItem('currentAccount');
  const urlParams = new URLSearchParams(window.location.search);
  const fromIndex = urlParams.get('fromIndex');


  if (fromIndex === 'true' && !permissions.canChooseService(currentAccount)) {
    // Forcer le filtre sur le compte courant
    document.getElementById('filterSelect').value = currentAccount;
    document.getElementById('filterSelect').disabled = true;
    document.getElementById('currentServiceLabel').textContent = `Mes enregistrements (${getAxe1Label(currentAccount)})`;
  }

  loadData();
}

function checkAuth() {
  const currentAccount = window.StockerAuth.sessionStore.getItem('currentAccount');
  if (!permissions.isKnown(accountId())) {
    window.location.href = 'login.html';
    return false;
  }

  // Nouvelle vérification pour l'accès à admin.html
  const urlParams = new URLSearchParams(window.location.search);
  const fromIndex = urlParams.get('fromIndex');
  
  // Autoriser l'accès si:
  // 1. C'est un admin OU
  // 2. On vient de index.html (paramètre fromIndex=true)
  if (!permissions.canChooseService(currentAccount) && fromIndex !== 'true') {
    window.location.href = 'index.html';
    return false;
  }

  applyAccountFilter(currentAccount);
  return true;
}

function applyAccountFilter(account) {
  const filterSelect = document.getElementById('filterSelect');
  const orderCard=document.getElementById('toOrderCount')?.closest('.stat-card'); if(orderCard&&!canPurchase()) orderCard.style.display='none';
  const currentServiceLabel = document.getElementById('currentServiceLabel');
  const urlParams = new URLSearchParams(window.location.search);
  const fromIndex = urlParams.get('fromIndex');

  // Ajouter la classe has-value au container du select
  const filterContainer = filterSelect.closest('.filter-container');
  
  if (fromIndex === 'true' && !permissions.canChooseService(account)) {
    filterSelect.value = account;
    filterSelect.disabled = true;
    currentServiceLabel.textContent = `Mes enregistrements (${getAxe1Label(account)})`;
    filterContainer.classList.add('has-value');
  } else if (permissions.canChooseService(account)) {
    filterSelect.disabled = false;
    filterSelect.value = '';
    currentServiceLabel.textContent = account === 'Admin' ? 'Tous les comptes (mode Admin)' : 'Tous les services (Manutention Papier)';
    if(account==='SCT=E762329') for(const option of filterSelect.options) if(option.value==='BOB329'||option.value==='Admin') option.hidden=true;
    filterContainer.classList.remove('has-value');
  } else {
    filterSelect.value = account;
    filterSelect.disabled = true;
    currentServiceLabel.textContent = getAxe1Label(account);
    filterContainer.classList.add('has-value');
  }
  
  // Mettre à jour le label de l'utilisateur connecté en haut à droite
  const currentServiceName = window.StockerAuth.sessionStore.getItem('currentServiceName');
  document.getElementById('currentUserLabel').textContent = currentServiceName || getAxe1Label(account);
}

function getAxe1Label(axe1) {
  const mappings = {
    'SCT=E260329': 'SCE Informations Sportives',
    'SCT=E272329': 'SCE Support Rédaction',
    'SCT=E370329': 'Maintenance Machines',
    'SCT=E382329': 'Service Rotatives',
    'SCT=E390329': 'Service Expédition',
    'SCT=E500329': 'Direction Vente',
    'SCT=E730329': 'LER Charges',
    'SCT=E736329': 'Service Travaux',
    'SCT=E760329': 'Achats Magasin',
    'SCT=E762329': 'Manutention Papier',
    'SCT=E772329': 'Coursiers',
    'SCT=E860329': 'Cantine',
    'SCT=E359329': 'SMI',
    'Admin': 'Compte Admin',
    "BOB329": "Bobines"
  };
  
  return mappings[axe1] || axe1;
}

function setupEventListeners() {
  setupStockOverview();
  // Ajout du bouton Retour
  if (!document.getElementById('backBtn')) {
  const backBtn = document.createElement('button');
  backBtn.id = 'backBtn';
  backBtn.textContent = 'Retour';
  backBtn.className = 'btn-secondary';
  backBtn.style.marginRight = '10px';

  const logoutBtn = document.getElementById('logoutBtn');
  logoutBtn.parentNode.insertBefore(backBtn, logoutBtn);

  backBtn.addEventListener('click', () => {
    const currentAccount = window.StockerAuth.sessionStore.getItem('currentAccount');
    if (currentAccount) {
      if (currentAccount === "BOB329") {
        window.location.href = "bobines.html";
      } else if (currentAccount === "Admin") {
        window.location.href = "login.html";
      } else {
        window.location.href = "index.html";
      }
    } else {
      window.location.href = "login.html";
    }
  });
}

  
  backBtn.addEventListener('click', () => {
    const currentAccount = window.StockerAuth.sessionStore.getItem('currentAccount');
     if (currentAccount) {
        // Si c'est le compte Bobines, rediriger vers bobines.html
        if (currentAccount === "BOB329") {
            window.location.href = "bobines.html";
        } 
        // Si c'est Admin, rediriger vers login.html
        else if (currentAccount === "Admin") {
            window.location.href = "login.html";
        } 
        // Tous les autres comptes vont vers index.html
        else {
            window.location.href = "index.html";
        }
    } else {
        window.location.href = "login.html";
    }
  });
 
  
  document.getElementById('logoutBtn').addEventListener('click', logout);
  document.getElementById('exportBtn').addEventListener('click', exportToCSV);
  for (const id of ['deleteSelectedBtn','deleteAllBtn']) { const el = document.getElementById(id); if (!isBobinesAccount()) el.style.display = 'none'; }
  document.getElementById('deleteSelectedBtn').addEventListener('click', confirmDeleteSelected);
  document.getElementById('deleteAllBtn').addEventListener('click', confirmDeleteAll);
  document.getElementById('resetFiltersBtn').addEventListener('click', resetFilters);
  document.getElementById('exportToDriveBtn').addEventListener('click', exportAndSendEmail);

  document.getElementById('searchInput').addEventListener('input', () => {
    currentPage = 1;
    filterData();
  });
  
  document.getElementById('filterSelect').addEventListener('change', () => {
    currentPage = 1;
    filterData();
  });
  
  const dateFilter = document.getElementById('dateFilter');
  const clearDateFilter = document.getElementById('clearDateFilter');
  const updateDateFilter = () => {
    clearDateFilter.hidden = !dateFilter.value;
    currentPage = 1;
    filterData();
  };
  dateFilter.addEventListener('change', updateDateFilter);
  clearDateFilter.addEventListener('click', () => {
    dateFilter.value = '';
    updateDateFilter();
  });
  clearDateFilter.hidden = !dateFilter.value;
  
  document.getElementById('commandeFilter').addEventListener('change', async () => {
    if (!canPurchase()) { document.getElementById('commandeFilter').value=''; return; }
    currentPage = 1;
    filterData();

    const commandeFilter = document.getElementById('commandeFilter').value;
    if (commandeFilter !== 'oui') {
      return;
    }

    if (filteredDocs.length === 0) {
      alert("Aucun produit à commander pour ce filtre.");
      return;
    }

    const choice = await showOrderMailPrompt();

    if (choice === 'yes') {
      await sendFilteredOrderEmail();
      return;
    }

    if (choice === 'cancel') {
      document.getElementById('commandeFilter').value = '';
      currentPage = 1;
      filterData();
    }
  });
  
  document.getElementById('movementFilter').addEventListener('change', () => {
    currentPage = 1;
    filterData();
  });
  document.getElementById('magasinFilter').addEventListener('change', () => {
    currentPage = 1;
    filterData();
  });

  document.getElementById('firstPageBtn').addEventListener('click', () => goToPage(1));
  document.getElementById('prevPageBtn').addEventListener('click', () => goToPage(currentPage - 1));
  document.getElementById('nextPageBtn').addEventListener('click', () => goToPage(currentPage + 1));
  document.getElementById('lastPageBtn').addEventListener('click', () => goToPage(totalPages));
  
  document.getElementById('selectAll').addEventListener('change', toggleSelectAll);
  document.getElementById('dataTable').addEventListener('click', handleTableClick);
}



function handleTableClick(e) {
  const target = e.target;
  const docId = target.dataset.id;

  if (!docId) return;

  if (target.classList.contains('view-btn')) {
    showDetails(docId);
  } else if (target.classList.contains('edit-btn')) {
    const doc = allDocs.find(d => d._id === docId);
    if (doc && canModifyAccountDocument(doc)) setupEditModal(doc);
  } else if (target.classList.contains('delete-btn')) {
    confirmDelete(docId);
  } else if (target.classList.contains('row-checkbox')) {
    if (target.checked) {
      selectedDocs.add(docId);
    } else {
      selectedDocs.delete(docId);
    }
    updateSelectedCount();
    updateSelectAllCheckbox();
  }
}

function resetFilters() {
  document.getElementById('searchInput').value = '';
  const account = window.StockerAuth.sessionStore.getItem('currentAccount');
  const accountFilter = document.getElementById('filterSelect');
  accountFilter.value = permissions.canChooseService(account) && !accountFilter.disabled ? '' : (account || '');
  document.getElementById('dateFilter').value = formatToDateTimeLocal(new Date()).slice(0, 10);
  document.getElementById('clearDateFilter').hidden = false;
  document.getElementById('commandeFilter').value = '';
  document.getElementById('magasinFilter').value = '';
  document.getElementById('movementFilter').value = '';
  currentPage = 1;
  filterData();
}

async function loadData() {
  if(dataLoadFlight){dataLoadAgain=true;return dataLoadFlight;}
  dataLoadFlight=(async()=>{
    do {
      dataLoadAgain=false;
      try {
        let referenceStates=null;
        stockReferenceWarning='';
        if(!window.StockerAuth.isTest && permissions.isStandardAccount(accountId())){
          try {
            const db=setupRemoteDB();
            if(navigator.onLine===false||window.StockerAuth.isOfflineSession())throw Error('Hors ligne');
            const remote=await db.allDocs({startkey:stockEngine.STATE_PREFIX,endkey:stockEngine.STATE_PREFIX+'\ufff0',include_docs:true,conflicts:true});
            referenceStates=remote.rows.map(row=>row.doc).filter(Boolean);
            // Toute session officielle peut achever le journal d'une opération déjà
            // validée par CouchDB, sans recalculer ni changer son compte opérateur.
            const engine=stockEngine.createEngine(db);
            for(let i=0;i<referenceStates.length;i++){
              const state=referenceStates[i];
              if(!state.pending_movement||state._conflicts?.length)continue;
              try {
                referenceStates[i]=await engine.settle(state.code_produit);
                await refreshCommittedStock([{record:state.pending_movement}]);
              }catch(error){stockReferenceWarning='Un journal distant reste à récupérer. Contactez Admin si le problème persiste.';console.warn(error);}
            }
          }catch(error){stockReferenceWarning='Stock affiché depuis le cache local : confirmation distante indisponible.';}
        }
        const result=await localDB.allDocs({include_docs:true,conflicts:true});
        const docs=result.rows.map(row=>row.doc).filter(doc=>doc&&!doc._id.startsWith('_design'));
        const states=referenceStates||docs.filter(stockEngine.isStockState);
        stockStateByCode=new Map(states.map(doc=>[normalizeProductCode(doc.code_produit||doc._id.replace(STOCK_STATE_PREFIX,'')),doc]));
        const conflicts=states.filter(doc=>doc._conflicts?.length).length;
        if(conflicts)stockReferenceWarning+=' '+conflicts+' état(s) en conflit : modifications bloquées.';
        const warning=document.getElementById('stockReferenceWarning');
        if(warning){warning.textContent=stockReferenceWarning.trim();warning.hidden=!stockReferenceWarning.trim();}
        const account=accountId();
        stockCalculationDocs=docs.filter(doc=>{
          if(stockEngine.isStockState(doc))return false;
          if(account==='Admin')return true;
          if(!account)return false;
          const isBobine=doc.axe1==='BOB329'||doc.type==='bobine';
          return account==='BOB329'?isBobine:!isBobine;
        });
        allDocs=docs.filter(doc=>!stockEngine.isStockState(doc)&&canViewAccountDocument(doc))
          .sort((a,b)=>stockEngine.createdTime(b)-stockEngine.createdTime(a));
        filterData();
      }catch(error){console.error('Erreur chargement des données',error);updateSyncStatus('is-error','Erreur de chargement des données : '+error.message);}
    }while(dataLoadAgain);
  })().finally(()=>{dataLoadFlight=null;});
  return dataLoadFlight;
}

function canViewAccountDocument(doc) {
  return permissions.canView(accountId(), doc);
}

function matchesMovement(doc, movement) {
  return !movement || (doc.type_mouvement || 'sortie') === movement;
}

function filterData() {
  const movement = document.getElementById('movementFilter')?.value || '';
  const searchTerm = document.getElementById('searchInput').value.trim().toLowerCase();
  const filterValue = document.getElementById('filterSelect').value;
  const dateFilterValue = document.getElementById('dateFilter').value;
  const commandeFilter = canPurchase() ? document.getElementById('commandeFilter').value : '';
  const magasinFilter = document.getElementById('magasinFilter').value;
  const docsForOrderCalculation = filterValue
    ? allDocs.filter((doc) => doc.axe1 === filterValue)
    : allDocs;
  const latestStocksByCode = new Map(
    buildLatestStockByProduct(docsForOrderCalculation).map((item) => [item.code, item])
  );

  filteredDocs = allDocs.filter(doc => {
    if (!canViewAccountDocument(doc)) return false;
    if (!matchesMovement(doc, movement)) return false;
    const rawCode = doc.code_produit ?? doc.codeproduit;
    const normalizedCode = rawCode ? String(rawCode).trim().toLowerCase() : '';

    // Filtre par compte
    if (filterValue && doc.axe1 !== filterValue) return false;
    
    // Filtre par date (uniquement si une date est spécifiée)
    if (dateFilterValue) {
      const docDate = getDocDate(doc);
      const filterDate = new Date(dateFilterValue + 'T00:00:00');
      
      if (!(docDate.getFullYear() === filterDate.getFullYear() &&
          docDate.getMonth() === filterDate.getMonth() && 
          docDate.getDate() === filterDate.getDate())) {
        return false;
      }
    }
    
    // Filtre "À commander"
    if (commandeFilter) {
      const latestStock = latestStocksByCode.get(normalizedCode);

      if (!latestStock || latestStock.latestDoc._id !== doc._id) {
        return false;
      }

     const shouldOrder = shouldOrderFromStockValues(
      latestStock.stockActuel,
      latestStock.stockMin,
      latestStock.stockMax,
        0
      );

      if (commandeFilter === 'oui' && !shouldOrder) {
        return false;
      }
      if (commandeFilter === 'non' && shouldOrder) {
        return false;
      }
    }

    // Filtre "Magasin"
    if (magasinFilter) {
      const magasinValue = doc.magasin ? doc.magasin.toString().trim().toUpperCase() : '';
      
      if (magasinFilter === 'ER-MG' && magasinValue !== 'ER-MG') {
        return false;
      }
      if (magasinFilter === 'ER-MP' && magasinValue !== 'ER-MP') {
        return false;
      }
    }
    
    // Filtre par recherche
    if (searchTerm) {
      const searchFields = [
        doc.code_produit?.toString().toLowerCase() || '',
        doc.designation?.toString().toLowerCase() || '',
        doc.axe2?.toString().toLowerCase() || '',
        doc.remarques?.toString().toLowerCase() || ''
      ];
      
      if (!searchFields.some(field => field.includes(searchTerm))) {
        return false;
      }
    }
    
    return true;
  });

  updateStats();
  renderTable();
  renderStockOverview();
}

function renderTable() {
  const tableBody = document.getElementById('dataTable').querySelector('tbody');
  tableBody.innerHTML = '';
  setStockColumnVisibility(true);
  setBobinesTableColumnsVisibility(isBobinesAccount());

  totalPages = Math.max(1, Math.ceil(filteredDocs.length / itemsPerPage));
  currentPage = Math.max(1, Math.min(currentPage, totalPages));
  
  const startIndex = (currentPage - 1) * itemsPerPage;
  const paginatedDocs = filteredDocs.slice(startIndex, startIndex + itemsPerPage);
  const coverageByCode = buildCoverageDaysByCode(stockCalculationDocs);

  paginatedDocs.forEach(doc => {
    const row = document.createElement('tr');
    const isSelected = selectedDocs.has(doc._id);
    const hasPhotos = Array.isArray(doc.photos) && doc.photos.length > 0;
    const shouldDisplayStock = isTrackedMagasin(doc.magasin);
    const stockValues = getResolvedStockValues(doc);
    const coverageDays = shouldDisplayStock
      ? coverageByCode.get(normalizeProductCode(doc.code_produit || doc.codeproduit)) ?? null
      : null;
    const hideBobinesColumns = isBobinesAccount();

    row.innerHTML = `
      <td><input type="checkbox" class="row-checkbox" data-id="${escapeHtml(doc._id)}" ${isSelected ? 'checked' : ''}></td>
      <td>${doc.date_sortie ? formatDateForDisplay(doc.date_sortie) : formatDateForDisplay(doc.created_at || doc._id)}</td>
      <td>${escapeHtml(doc.code_produit || '')}</td>
      ${hideBobinesColumns ? '' : `<td class="designation-cell" title="${escapeHtml(doc.designation || '')}">${escapeHtml(doc.designation || '')}</td>`}
      <td>${doc.type_mouvement === 'regularisation' ? 'Régul. ' + (Number(doc.ecart_stock) > 0 ? '+' : '') + Number(doc.ecart_stock || 0) : doc.type_mouvement === 'entree' ? '+' + Number(doc.quantite_receptionnee || 0) : escapeHtml(doc.quantité_consommee ?? doc.quantite_consommee ?? '')}</td>
      ${hideBobinesColumns ? '' : `<td>${escapeHtml(doc.unites || '')}</td>`}
      ${hideBobinesColumns || !canPurchase() ? '' : `<td>${escapeHtml(doc.a_commander || '')}</td>`}
      ${hideBobinesColumns ? '' : `<td>${escapeHtml(doc.magasin || '')}</td>`}
      <td>${escapeHtml(getAxe1Label(doc.axe1))}</td>
      ${hideBobinesColumns ? '' : `<td>${escapeHtml(doc.axe2 || '')}</td>`}
      ${hideBobinesColumns ? '' : `<td>${shouldDisplayStock ? stockValues.stockActuel : ''}</td>`}
      ${hideBobinesColumns ? '' : `<td>${shouldDisplayStock ? stockValues.stockMin : ''}</td>`}
      ${hideBobinesColumns ? '' : `<td>${shouldDisplayStock ? stockValues.stockMax : ''}</td>`}
      ${hideBobinesColumns ? '' : `<td>${shouldDisplayStock ? formatCoverageDays(coverageDays) : ''}</td>`}
      <td class="photo-indicator">${hasPhotos ? '📷' : ''}</td>
      <td>
        <div class="action-buttons-container">
          <button class="view-btn" data-id="${escapeHtml(doc._id)}">👁️</button>
          ${canModifyAccountDocument(doc) ? `<button class="edit-btn" data-id="${escapeHtml(doc._id)}">✏️</button>` : ""}
          ${!canModifyAccountDocument(doc) ? "" : shouldDisplayStock ? (getCancellation(doc) ? '<strong>Annulé</strong>' : permissions.canCancel(accountId(), doc) ? `<button class="delete-btn" data-id="${escapeHtml(doc._id)}" title="Annuler le mouvement">Annuler</button>` : '') : `<button class="delete-btn" data-id="${escapeHtml(doc._id)}">🗑️</button>`}
        </div>
      </td>
    `;

    tableBody.appendChild(row);
  });

  updatePagination();
}

function getDocDate(doc) {
  const d = new Date(doc.date_sortie || doc.created_at || doc._id);
  return Number.isNaN(d.getTime()) ? new Date(0) : d;
}

function getNumericValue(...values) {
  for (const value of values) {
    if(value===null||value===undefined||value==='')continue;
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  return null;
}

function getQuantityValue(doc) {
  if (!isConsumptionExport(doc)) return 0;
  return getNumericValue(doc.quantité_consommee, doc.quantite_consommee) || 0;
}

function getCoverageDaysForProduct(code, stockActuel, docs = stockCalculationDocs, periodDays = 30) {
  const normalizedCode = normalizeProductCode(code);
  if (!normalizedCode) return null;

  const now = Date.now();
  const periodMs = periodDays * 24 * 60 * 60 * 1000;
  const consumedQty = docs.reduce((sum, doc) => {
    const docCode = normalizeProductCode(doc.code_produit ?? doc.codeproduit);
    if (docCode !== normalizedCode) return sum;
    if (getDocDate(doc).getTime() <= now - periodMs) return sum;
    return sum + getQuantityValue(doc);
  }, 0);

  if (consumedQty <= 0) return null;

  const dailyConsumption = consumedQty / periodDays;
  if (dailyConsumption <= 0) return null;

  return stockActuel / dailyConsumption;
}

function formatCoverageDays(coverageDays) {
  if (coverageDays === null || coverageDays === undefined || !Number.isFinite(coverageDays)) {
    return '-';
  }

  if (coverageDays <= 0) {
    return '0 j';
  }

  return `${coverageDays.toFixed(1)} j`;
}

function buildCoverageDaysByCode(docs = stockCalculationDocs, periodDays = 30) {
  const latestStocks = buildLatestStockByProduct(docs);
  const coverageByCode = new Map();

  latestStocks.forEach((item) => {
    coverageByCode.set(item.code, getCoverageDaysForProduct(item.code, item.stockActuel, docs, periodDays));
  });

  return coverageByCode;
}

function buildLatestStockByProduct(docs) {
  const latestDocsByCode = new Map();

  docs.forEach((doc) => {
    const rawCode = doc.code_produit ?? doc.codeproduit;
    const normalizedCode = rawCode ? String(rawCode).trim().toLowerCase() : '';
    if (!normalizedCode) return;

    const timestamp = getDocDate(doc).getTime();
    const previous = latestDocsByCode.get(normalizedCode);

    if (!previous || timestamp > previous.timestamp) {
      latestDocsByCode.set(normalizedCode, { doc, timestamp });
    }
  });

  return Array.from(latestDocsByCode.entries()).map(([normalizedCode, entry]) => {
    const stockValues = getResolvedStockValues(entry.doc);
    return {
      code: normalizedCode,
      stockActuel: stockValues.stockActuel,
      stockMin: stockValues.stockMin,
      stockMax: stockValues.stockMax,
      timestamp: entry.timestamp,
      latestDoc: entry.doc
    };
  });
}

function getStockStatus(stockActuel, stockMin, stockMax, quantiteConsommee) {
  const stockApres=Math.max(0,stockActuel-quantiteConsommee);
  return {shouldOrder:stockApres===0||stockApres<=stockMin};
}

function shouldOrderFromStockValues(stockActuel, stockMin, stockMax, quantiteConsommee = 0) {
  return getStockStatus(stockActuel, stockMin, stockMax, quantiteConsommee).shouldOrder;
}

function updateEditCommanderField() {
  const commanderField = document.getElementById('edit_a_commander');
  if (!commanderField) return;

  const stockActuel = parseNonNegativeNumber(document.getElementById('edit_stock_actuel')?.value, 0);
  const stockMin = parseNonNegativeNumber(document.getElementById('edit_stock_min')?.value, 0);
  const stockMax = parseNonNegativeNumber(document.getElementById('edit_stock_max')?.value, 0);
  const quantiteConsommee = parseNonNegativeNumber(
    document.getElementById('edit_quantité_consommee')?.value ?? document.getElementById('edit_quantite_consommee')?.value,
    0
  );

  const status = getStockStatus(stockActuel, stockMin, stockMax, quantiteConsommee);
  commanderField.value = status.shouldOrder ? 'Oui' : 'Non';
}

function bindEditStockFieldListeners() {
  ['edit_stock_actuel', 'edit_stock_min', 'edit_stock_max', 'edit_quantité_consommee', 'edit_quantite_consommee']
    .forEach((id) => {
      const input = document.getElementById(id);
      if (!input) return;
      input.addEventListener('input', updateEditCommanderField);
      input.addEventListener('change', updateEditCommanderField);
    });

  updateEditCommanderField();
}

function getCodeLabel(doc) {
  return doc.code_produit || doc.codeproduit || 'sans-code';
}

function getDesignationLabel(doc) {
  return doc.designation || doc.Designation || 'Sans désignation';
}

function renderTopProducts(topProducts) {
  const container = document.getElementById('topProductsList');
  if (!container) return;

  if (!topProducts.length) {
    container.innerHTML = '<div class="top-product-row">Aucune sortie sur les 30 derniers jours.</div>';
    return;
  }

  container.innerHTML = topProducts.map((item, idx) => `
    <div class="top-product-row">
      <span class="top-product-rank">#${idx + 1}</span>
      <span class="top-product-code">${escapeHtml(item.code)}</span>
      <span>${escapeHtml(item.designation)}</span>
      <span class="top-product-qty">${item.qty.toLocaleString('fr-FR')}</span>
    </div>
  `).join('');
}

function updateStats() {
  const currentAccount = window.StockerAuth.sessionStore.getItem('currentAccount');
  const isAdmin = permissions.canChooseService(currentAccount);
  
  // Filtrer les données par service (sauf pour l'admin)
  const filteredByAccount = isAdmin 
    ? allDocs 
    : allDocs.filter(doc => doc.axe1 === currentAccount);

  // 1. Statistiques de base
  document.getElementById('totalCount').textContent = filteredByAccount.length;

  // 2. Activité récente (7 jours)
  const last7Days = filteredByAccount.filter(doc => {
    const docDate = getDocDate(doc);
    return docDate > new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  });
  document.getElementById('last7DaysCount').textContent = last7Days.length;
  document.getElementById('qtyOut7Days').textContent = last7Days
    .reduce((sum, doc) => sum + getQuantityValue(doc), 0)
    .toLocaleString('fr-FR');

  // 3. Articles à commander (calculés depuis le dernier stock par produit)
  const latestStocks = buildLatestStockByProduct(filteredByAccount);
  const toOrder = canPurchase() ? latestStocks.filter(item =>
    shouldOrderFromStockValues(item.stockActuel, item.stockMin, item.stockMax)
  ) : [];
  document.getElementById('toOrderCount').textContent = toOrder.length;
  document.getElementById('urgentOrders').textContent = toOrder.length > 5 ? "!" : "";
  document.getElementById('trackedProductsCount').textContent = latestStocks.length;

  const ruptures = latestStocks.filter(item => item.stockActuel <= 0);
  const underMin = latestStocks.filter(item => item.stockActuel > 0 && item.stockActuel <= item.stockMin);
  const maxReached = latestStocks.filter(item => item.stockMax > 0 && item.stockActuel >= item.stockMax);

  document.getElementById('ruptureCount').textContent = ruptures.length;
  document.getElementById('underMinCount').textContent = underMin.length;
  document.getElementById('maxReachedCount').textContent = maxReached.length;

  // 4. Répartition par magasin
  const magasinMP = filteredByAccount.filter(doc => doc.magasin === 'ER-MP').length;
  const magasinMG = filteredByAccount.filter(doc => doc.magasin === 'ER-MG').length;
  document.getElementById('magasinMP').textContent = magasinMP;
  document.getElementById('magasinMG').textContent = magasinMG;
  document.getElementById('trendTotal').textContent = `${latestStocks.length} produit(s) suivis`;

  const now = Date.now();
  const window30d = 30 * 24 * 60 * 60 * 1000;
  const last30DaysDocs = filteredByAccount.filter((doc) => getDocDate(doc).getTime() > (now - window30d));

  const topByCode = new Map();
  last30DaysDocs.forEach((doc) => {
    const normalizedCode = getCodeLabel(doc).toString().trim().toLowerCase();
    if (!normalizedCode) return;
    const qty = getQuantityValue(doc);
    if (qty <= 0) return;

    const existing = topByCode.get(normalizedCode) || {
      code: getCodeLabel(doc),
      designation: getDesignationLabel(doc),
      qty: 0
    };
    existing.qty += qty;
    if ((!existing.designation || existing.designation === 'Sans désignation') && getDesignationLabel(doc) !== 'Sans désignation') {
      existing.designation = getDesignationLabel(doc);
    }
    topByCode.set(normalizedCode, existing);
  });

  const topProducts = Array.from(topByCode.values())
    .sort((a, b) => b.qty - a.qty)
    .slice(0, 10);
  renderTopProducts(topProducts);

  const coverages = latestStocks.map((item) => {
    return getCoverageDaysForProduct(item.code || '', item.stockActuel, stockCalculationDocs);
  }).filter((value) => value !== null && Number.isFinite(value));

  const avgCoverage = coverages.length
    ? (coverages.reduce((sum, days) => sum + days, 0) / coverages.length)
    : 0;
  document.getElementById('avgCoverageDays').textContent = avgCoverage ? avgCoverage.toFixed(1) : '0';

  // [Optionnel] Tendances (flèches ↑/↓)
  updateTrends(filteredByAccount);
}

// Fonction pour calculer les tendances
function updateTrends(data) {
  const now = Date.now();
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  const lastWeekData = data.filter(doc => {
    const docTime = getDocDate(doc).getTime();
    return docTime > (now - 2 * weekMs) && docTime <= (now - weekMs);
  });

  const currentWeekData = data.filter(doc => {
    const docTime = getDocDate(doc).getTime();
    return docTime > (now - weekMs);
  });

  const trendElement = document.getElementById('trend7Days');
  if (lastWeekData.length > 0) {
    const trend = ((currentWeekData.length - lastWeekData.length) / lastWeekData.length) * 100;
    trendElement.innerHTML = trend >= 0 ? `↑ ${Math.abs(trend.toFixed(1))}%` : `↓ ${Math.abs(trend.toFixed(1))}%`;
    trendElement.style.color = trend >= 0 ? '#2ecc71' : '#e74c3c';
  } else {
    trendElement.textContent = 'N/A';
    trendElement.style.color = '#6c757d';
  }
}

function updateSelectedCount() {
  document.getElementById('selectedCount').textContent = selectedDocs.size;
}

function updateSelectAllCheckbox() {
  const allChecked = filteredDocs.every(doc => selectedDocs.has(doc._id));
  document.getElementById('selectAll').checked = allChecked && filteredDocs.length > 0;
  document.getElementById('selectAll').indeterminate = 
    !allChecked && filteredDocs.some(doc => selectedDocs.has(doc._id));
}

function toggleSelectAll(e) {
  const checkboxes = document.querySelectorAll('.row-checkbox');
  checkboxes.forEach(checkbox => {
    checkbox.checked = e.target.checked;
    const docId = checkbox.dataset.id;
    if (e.target.checked) {
      selectedDocs.add(docId);
    } else {
      selectedDocs.delete(docId);
    }
  });
  updateSelectedCount();
}

function updatePagination() {
  const pageInfo = document.getElementById('paginationInfo');
  const pageNumbers = document.getElementById('pageNumbers');
  
  pageInfo.textContent = `Page ${currentPage} sur ${totalPages} - ${filteredDocs.length} éléments`;
  
  document.getElementById('firstPageBtn').disabled = currentPage === 1;
  document.getElementById('prevPageBtn').disabled = currentPage === 1;
  document.getElementById('nextPageBtn').disabled = currentPage === totalPages;
  document.getElementById('lastPageBtn').disabled = currentPage === totalPages;
  
  pageNumbers.innerHTML = '';
  const startPage = Math.max(1, currentPage - 2);
  const endPage = Math.min(totalPages, currentPage + 2);
  
  for (let i = startPage; i <= endPage; i++) {
    const pageBtn = document.createElement('button');
    pageBtn.textContent = i;
    pageBtn.className = i === currentPage ? 'active' : '';
    pageBtn.addEventListener('click', () => goToPage(i));
    pageNumbers.appendChild(pageBtn);
  }
}

function goToPage(page) {
  if (page < 1 || page > totalPages) return;
  currentPage = page;
  renderTable();
}

function setupEditModal(doc) {
  if (!canModifyAccountDocument(doc)) return;
  // Réinitialiser les photos temporaires
  editModalPhotos = [];
  const editableDoc = { ...doc };
  const modalContent = `
    <div class="edit-modal-content purchase-dialog">
      <span class="close-btn">&times;</span>
      <h2 class="purchase-heading">Modifier le mouvement</h2><div class="purchase-content">
      ${isTrackedMagasin(doc.magasin) ? '<p>Les quantités et niveaux de stock historiques sont verrouillés. Une correction de stock nécessite un mouvement distinct.</p>' : ''}
      <form id="editForm">
        ${generateEditFields(editableDoc)}
        
        <div class="photo-section" style="margin-top: 20px; padding-top: 20px; border-top: 1px solid #ddd;">
          <h3 style="margin-bottom: 10px;">📸 Photos</h3>
          <div class="photo-buttons">
            <button type="button" id="takePhotoBtnModal">
              <span style="font-size: 1.2em;">📸</span> Prendre une photo
            </button>
            <button type="button" id="chooseGalleryBtnModal">
              <span style="font-size: 1.2em;">🖼️</span> Choisir depuis la galerie
            </button>
            <input type="file" id="cameraInputModal" accept="image/*" capture="environment" style="display:none;">
            <input type="file" id="galleryInputModal" accept="image/*" multiple style="display:none;">
          </div>
          <p class="photo-count">Photos : <span id="photoCountModal">${escapeHtml(doc.photos ? doc.photos.length : 0)}</span>/3</p>
          <div id="previewContainerModal" class="preview-container"></div>
        </div>
      </form>
      </div><div class="modal-actions purchase-actions">
        <button id="saveEditBtn" class="btn-primary purchase-send">Enregistrer</button>
        <button id="cancelEditBtn" class="btn-secondary purchase-close">Annuler</button>
      </div>
    </div>
  `;
  
  const modal = modalManager.openModal(modalContent, true);
  bindEditStockFieldListeners();

  // Initialiser les photos existantes
  if (doc.photos && doc.photos.length > 0) {
    editModalPhotos = (Array.isArray(doc.photos) ? doc.photos : [doc.photos]).map(photoBase64 => ({ dataUrl: photoBase64, existing: true }));
    renderModalPhotoPreviews();
  }

  // Écouteurs pour les boutons de photo
  modal.querySelector('#cameraInputModal').addEventListener('change', (e) => handleModalFiles(e.target.files));
  modal.querySelector('#galleryInputModal').addEventListener('change', (e) => handleModalFiles(e.target.files));
  modal.querySelector('#takePhotoBtnModal').addEventListener('click', (e) => {
    e.preventDefault();
    modal.querySelector('#cameraInputModal').click();
  });
  modal.querySelector('#chooseGalleryBtnModal').addEventListener('click', (e) => {
    e.preventDefault();
    modal.querySelector('#galleryInputModal').click();
  });

  modal.querySelector('.close-btn').addEventListener('click', () => {
    editModalPhotos = [];
    modalManager.closeCurrent();
  });
  
  modal.querySelector('#cancelEditBtn').addEventListener('click', () => {
    editModalPhotos = [];
    modalManager.closeCurrent();
  });

  modal.querySelector('#saveEditBtn').addEventListener('click', async (e) => {
    e.preventDefault();
    if (!(await saveEditedDoc(doc._id))) return;
    editModalPhotos = [];
    modalManager.closeCurrent();
  });
}

function canModifyAccountDocument(doc) {
  return permissions.canModify(accountId(), doc);
}
function canEditMovementField(doc, key) {
  if (['_id','_rev','axe1','axe2','compte_operateur','type','type_mouvement','photos','a_commander'].includes(key) || key.startsWith('_')) return false;
  if (!isTrackedMagasin(doc.magasin)) return ['date_sortie','code_produit','codeproduit','designation','quantité_consommee','quantite_consommee','unites','remarques','fournisseur','numero_commande','numero_bl'].includes(key);
  return ['remarques','fournisseur','numero_commande','numero_bl','axe2'].includes(key);
}

function generateEditFields(doc) {
  let fields = '';
  const excludedFields = ['_id', '_rev', 'axe1', 'type', 'type_mouvement', 'photos'];
  // Vérifier si c'est une bobine
  const isBobine = doc.axe1 === 'BOB329' || doc.type === 'bobine';
  
  for (const [key, value] of Object.entries(doc)) {
    if (excludedFields.includes(key) || key.startsWith('_') || (!canPurchase() && key === 'a_commander')) continue;
    
    fields += `
      <div class="form-group">
        <label for="edit_${escapeHtml(key)}">${escapeHtml(formatFieldName(key))}:</label>
        ${canEditMovementField(doc, key) ? getInputField(key, value, isBobine) : `<span class="form-control" style="display:block;white-space:pre-wrap">${escapeHtml(value)}</span>`}
      </div>
    `;
  }
  
  return fields;
}

function getInputField(key, value, isBobine = false) {
  if (key === 'a_commander') {
    return `
      <input type="text" id="edit_${escapeHtml(key)}" class="form-control" value="${escapeHtml(value || '')}" readonly disabled>
    `;
  } else if (key === 'unites') {
    // Pour les bobines, défaut "bobine", sinon vide
    const defaultValue = isBobine ? 'bobine' : (value || '');
    return `
      <input type="text" id="edit_${escapeHtml(key)}" class="form-control" value="${escapeHtml(defaultValue)}">
    `;
  } else if (key === 'magasin') {
    // Pour les bobines, défaut "EN-MP", sinon vide
    const defaultValue = isBobine ? 'EN-MP' : (value || '');
    return `
      <input type="text" id="edit_${escapeHtml(key)}" class="form-control" value="${escapeHtml(defaultValue)}">
    `;
  } else if (key === 'date_sortie') {
    return `<input type="datetime-local" id="edit_${escapeHtml(key)}" class="form-control" value="${formatToDateTimeLocal(value)}">`;
  } else if (key === 'remarques') {
    return `<textarea id="edit_${escapeHtml(key)}" class="form-control">${escapeHtml(value || '')}</textarea>`;
  } else {
    const type = typeof value === 'number' ? 'number' : 'text';
    return `<input type="${type}" id="edit_${escapeHtml(key)}" class="form-control" value="${escapeHtml(value || '')}">`;
  }
}

async function saveEditedDoc(docId) {
  try {
    let doc = await localDB.get(docId,{conflicts:true});
    if (!(await ensureAuthenticatedSession()) || !canModifyAccountDocument(doc) || doc.type === 'stock_state') {
      throw new Error('Modification interdite pour ce compte');
    }
    let writeDB=localDB;
    if(isTrackedMagasin(doc.magasin)&&!window.StockerAuth.isTest){
      if(!await getStockEngineForWrite())throw Error('Connexion CouchDB requise pour modifier un mouvement confirmé.');
      writeDB=setupRemoteDB();
      const remoteDoc=await writeDB.get(docId,{conflicts:true});
      if(remoteDoc._rev!==doc._rev)throw Error('Mouvement modifié : rechargez puis réessayez.');
      doc=remoteDoc;
    }
    if(doc._conflicts?.length||!canModifyAccountDocument(doc))throw Error('Mouvement en conflit ou accès interdit.');
    const form = document.getElementById('editForm');
    const inputs = form.querySelectorAll('input, select, textarea');
    
    inputs.forEach(input => {
      const key = input.id.replace('edit_', '');
      if (!input.id.startsWith('edit_') || !canEditMovementField(doc, key)) return;
      if (input.type === 'datetime-local') {
        doc[key] = input.value ? new Date(input.value).toISOString() : '';
      } else {
        doc[key] = input.type === 'number' ? parseFloat(input.value) : input.value;
      }
    });

    // Sauvegarder les photos modifiées
    if (editModalPhotos.length > 0) {
      doc.photos = editModalPhotos.map(photo => photo.dataUrl || photo);
    } else {
      doc.photos = [];
    }
    
    await writeDB.put(doc);
    if(writeDB!==localDB)try{await localDB.replicate.from(writeDB,{doc_ids:[docId]});}catch(error){console.warn(error);}
    alert('Modifications enregistrées avec succès');

    await loadData();
    return true;
  } catch (error) {
    console.error("Erreur lors de la mise à jour:", error);
    alert(error.message || "Erreur lors de la mise à jour");
    return false;
  }
}

function handleModalFiles(fileList) {
  const files = Array.from(fileList);
  if (editModalPhotos.length + files.length > 3) {
    alert("Maximum 3 photos !");
    return;
  }

  files.forEach((file) => {
    if (!file.type.startsWith('image/')) return;
    compresserImage(file, (blob) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        editModalPhotos.push({ dataUrl: e.target.result, existing: false });
        renderModalPhotoPreviews();
      };
      reader.readAsDataURL(blob);
    });
  });
}

function showOrderMailPrompt() {
  if (!canPurchase()) return Promise.resolve('cancel');
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.style.position = 'fixed';
    overlay.style.inset = '0';
    overlay.style.background = 'rgba(0, 0, 0, 0.45)';
    overlay.style.display = 'flex';
    overlay.style.alignItems = 'center';
    overlay.style.justifyContent = 'center';
    overlay.style.zIndex = '9999';

    const dialog = document.createElement('div');
    dialog.style.background = '#fff';
    dialog.style.borderRadius = '12px';
    dialog.style.padding = '20px';
    dialog.style.width = 'min(420px, calc(100vw - 32px))';
    dialog.style.boxShadow = '0 18px 48px rgba(0, 0, 0, 0.2)';

    const title = document.createElement('p');
    title.textContent = 'Voulez vous envoyer un mail pour la commande ?';
    title.style.margin = '0 0 16px';
    title.style.fontSize = '16px';
    title.style.fontWeight = '600';

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '10px';
    actions.style.justifyContent = 'flex-end';
    actions.style.flexWrap = 'wrap';

    const choices = [
      { label: 'Oui', value: 'yes' },
      { label: 'Non', value: 'no' },
      { label: 'Annuler', value: 'cancel' }
    ];

    const cleanup = (value) => {
      overlay.remove();
      resolve(value);
    };

    choices.forEach((choice) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = choice.label;
      button.className = choice.value === 'yes' ? 'btn-primary' : 'btn-secondary';
      button.addEventListener('click', () => cleanup(choice.value));
      actions.appendChild(button);
    });

    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) {
        cleanup('cancel');
      }
    });

    dialog.appendChild(title);
    dialog.appendChild(actions);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
  });
}

function renderModalPhotoPreviews() {
  const container = document.getElementById('previewContainerModal');
  const count = document.getElementById('photoCountModal');
  
  if (!container || !count) return;
  
  container.innerHTML = '';
  count.textContent = editModalPhotos.length;
  
  editModalPhotos.forEach((photo, index) => {
    const wrapper = document.createElement('div');
    wrapper.className = 'preview-image';

    const img = document.createElement('img');
    const source = photo.dataUrl || photo;
    if (!safePhoto(source)) return;
    img.src = source;

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'remove-button';
    removeBtn.textContent = 'x';

    removeBtn.addEventListener('click', (e) => {
      e.preventDefault();
      editModalPhotos.splice(index, 1);
      renderModalPhotoPreviews();
    });

    wrapper.appendChild(img);
    wrapper.appendChild(removeBtn);
    container.appendChild(wrapper);
  });
}

function formatFieldName(key) {
  const names = {
    code_produit: "Code Produit",
    quantité_consommee: 'Quantité Consommée',
    quantite_consommee: 'Quantité Consommée',
    a_commander: "À Commander",
    magasin: "Magasin",
    unites: "Unités",
    date_sortie: "Date de Sortie",
    stock_actuel: "Stock actuel",
    stock_min: "Stock min",
    stock_max: "Stock max"
  };
  return names[key] || key.replace(/_/g, ' ');
}

function isConsumptionExport(doc) {
  return !getCancellation(doc) && (!doc.type_mouvement || doc.type_mouvement === 'sortie');
}

function exportToCSV() {
  const sorties = filteredDocs.filter(doc => canViewAccountDocument(doc) && isConsumptionExport(doc));
  if (sorties.length === 0) {
    alert("Aucune sortie à exporter");
    return;
  }

  const headers = ["Code Produit", "Quantité Consommée", "Axe 1", "Axe 2"];
  let csvContent = "\uFEFF";
  csvContent += headers.join(";") + "\r\n";
  
  sorties.forEach(doc => {
    const row = [
      doc.code_produit || '',
      doc.quantité_consommee ?? doc.quantite_consommee ?? '',
      doc.axe1 || '',
      doc.axe2 || ''
    ].map(field => {
      field = field.toString().replace(/"/g, '""');
      return field.includes(';') ? `"${field}"` : field;
    });
    
    csvContent += row.join(";") + "\r\n";
  });

  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  
  const magasinFilter = document.getElementById('magasinFilter').value;
  let filename = `export_stock_${new Date().toISOString().slice(0,10)}`;
  
  if (magasinFilter) {
    filename += `_${magasinFilter}`;
  }
  
  filename += '.csv';
  
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  
  setTimeout(() => {
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, 100);
}

function generateCSVContent() {
  const headers = ["Code Produit", "Quantité Consommée", "Axe 1", "Axe 2"];
  let csvContent = "\uFEFF";
  csvContent += headers.join(";") + "\r\n";
  
  filteredDocs.filter(doc => canViewAccountDocument(doc) && isConsumptionExport(doc)).forEach(doc => {
    const row = [
      doc.code_produit || '',
      doc.quantité_consommee || '',
      doc.axe1 || '',
      doc.axe2 || ''
    ].map(field => {
      field = field.toString().replace(/"/g, '""');
      return field.includes(';') ? `"${field}"` : field;
    });
    
    csvContent += row.join(";") + "\r\n";
  });

  return csvContent;
}

function toBase64(str) {
  return btoa(encodeURIComponent(str).replace(/%([0-9A-F]{2})/g, (match, p1) => {
    return String.fromCharCode(parseInt(p1, 16));
  }));
}

async function exportAndSendEmail() {
  if (window.StockerAuth.isTest) { alert('Envoi de mail désactivé en test'); return; }
  try {
    if (!checkAuth()) return;
    
    const sorties = filteredDocs.filter(doc => canViewAccountDocument(doc) && isConsumptionExport(doc));
    if (sorties.length === 0) {
      alert("Aucune sortie à exporter");
      return;
    }

    const dateFilterValue = document.getElementById('dateFilter').value;
    const dateToUse = dateFilterValue ? new Date(dateFilterValue) : new Date();
    const dateStr = formatDateForFilename(dateToUse);
    const magasinFilter = document.getElementById('magasinFilter').value;
    let filename = `export_stock_${dateStr}`;
    if (magasinFilter) filename += `_${magasinFilter}`;
    filename += '.csv';

    await sendDocsToPurchasingEmail({
      docs: sorties,
      filename,
      subject: `Export Stocks ${dateStr}${magasinFilter ? ` (${magasinFilter})` : ''}`,
      bodyText: 'Veuillez trouver ci-joint l\'export des stocks.'
    });

    alert(`Export envoyé avec succès: ${filename}`);
  } catch (error) {
    console.error("Erreur d'envoi:", error);
    alert(`Erreur lors de l'envoi: ${error.message}`);
  }
}

async function sendFilteredOrderEmail() {
  if (!canPurchase()) { alert('Fonction réservée au compte Admin'); return; }
  const items = buildLatestStockByProduct(filteredDocs.filter(d=>canViewAccountDocument(d)&&isTrackedMagasin(d.magasin)));
  const panel = document.createElement('dialog');
  panel.className='purchase-dialog';
  const heading=document.createElement('h3');heading.className='purchase-heading';heading.id='purchase-dialog-title';heading.textContent='Préparer le mail aux achats';panel.setAttribute('aria-labelledby',heading.id);panel.append(heading);
  const content=document.createElement('div');content.className='purchase-content';panel.append(content);
  const intro=document.createElement('p');intro.className='purchase-intro';intro.textContent='Sélectionnez les références et ajustez les quantités avant de valider la demande.';content.append(intro);
  const rows=[];
  for(const item of items){
    const p=reorderProposal(item);
    if(p.invalid||p.qty===null||p.qty<=0)continue;
    const state=getStockStateForCode(item.code);if(!state)continue;
    const line=document.createElement('div');line.className='purchase-line';
    const check=document.createElement('input');check.type='checkbox';check.checked=true;
    check.setAttribute('aria-label','Sélectionner '+item.code);
    const label=document.createElement('div');label.className='purchase-product';
    const name=document.createElement('strong');name.textContent=item.code+' — '+(item.latestDoc.designation||'');
    const meta=document.createElement('span');meta.className='purchase-meta';meta.textContent='Stock : '+item.stockActuel+' · En attente : '+pendingOrderQuantity(state);label.append(name,meta);
    const qtyLabel=document.createElement('label');qtyLabel.className='purchase-qty';qtyLabel.textContent='Quantité';
    const input=document.createElement('input');input.type='number';input.min='0';input.step='any';input.value=p.qty;input.setAttribute('aria-label','Quantité à commander pour '+item.code);qtyLabel.append(input);
    line.append(check,label,qtyLabel);content.append(line);rows.push({item,state,check,input});
  }
  if(!rows.length){alert('Aucune proposition valide non couverte par une demande en cours.');return;}
  const previewTitle=document.createElement('h4');previewTitle.className='purchase-preview-title';previewTitle.textContent='Aperçu du mail';content.append(previewTitle);
  const preview=document.createElement('pre');preview.className='purchase-preview';content.append(preview);
  const selected=()=>rows.filter(x=>x.check.checked).map(x=>({...x,qty:Number(x.input.value)}));
  const body=()=>['Bonjour,','Merci de procéder au réapprovisionnement des références suivantes :',...selected().map(x=>x.item.code+' | '+(x.item.latestDoc.designation||'')+' | '+x.qty+' '+(x.item.latestDoc.unites||'')),'Cordialement.'].join('\n');
  const refresh=()=>{preview.textContent=body();};panel.addEventListener('input',refresh);refresh();
  const actions=document.createElement('div');actions.className='purchase-actions';panel.append(actions);
  const close=document.createElement('button');close.className='purchase-close';close.textContent='Fermer';close.onclick=()=>panel.close();actions.append(close);
  const send=document.createElement('button');send.textContent=window.StockerAuth.isTest?'Simuler l’envoi':'Envoyer aux achats';send.className='purchase-send';actions.append(send);
  send.onclick=async()=>{
    send.disabled=true;
    try{
      await requireOnlineAdmin();
      const chosen=selected();if(!chosen.length||chosen.some(x=>!Number.isFinite(x.qty)||x.qty<=0))throw Error('Sélectionnez des quantités positives');
      const engine=await requireStockEngine();
      for(const x of chosen){const fresh=await engine.settle(x.item.code);if(!fresh||fresh._rev!==x.state._rev)throw Error('Stock ou demande modifié : fermez et rechargez.');}
      if(!confirm('Confirmer la demande pour '+chosen.length+' référence(s) ?'))return;
      await requireOnlineAdmin();
      const id=new Date().toISOString()+'-'+Math.random().toString(36).slice(2);
      if(!window.StockerAuth.isTest)await sendDocsToPurchasingEmail({docs:chosen.map(x=>({...x.item.latestDoc,photos:[],quantité_consommee:x.qty})),purpose:'replenishment',filename:'reapprovisionnement.csv',subject:'Demande de réapprovisionnement',bodyText:body()});
      const failures=[];
      for(const x of chosen){try{
        await engine.updateMetadata(x.item.code,null,state=>({...state.demandes_achat,[id]:state.demandes_achat?.[id]||{date:new Date().toISOString(),quantite:x.qty,recu:0,statut:'envoyee',compte:accountId()}}),true);
      }catch(e){failures.push(x.item.code);}}
      panel.close();await loadData();
      alert(failures.length?'Envoi effectué mais suivi non enregistré pour : '+failures.join(', ')+' — ne pas renvoyer sans vérification.':window.StockerAuth.isTest?'Envoi simulé et demandes enregistrées localement.':'Demande envoyée et enregistrée.');
    }catch(e){alert(e.message);}finally{send.disabled=false;}
  };
  panel.addEventListener('close',()=>panel.remove(),{once:true});document.body.append(panel);panel.showModal();
}

function formatDateForFilename(date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')
  ].join('-');
}

function chunkSplit(str, length) {
  return str.match(new RegExp(`.{1,${length}}`, 'g')).join("\r\n");
}

function loadGAPI() {
  return new Promise((resolve, reject) => {
    if (window.google && window.google.accounts) {
      return resolve();
    }

    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    
    script.onload = () => {
      if (window.google && window.google.accounts) {
        resolve();
      } else {
        reject(new Error("L'API Google n'est pas disponible après chargement"));
      }
    };
    
    script.onerror = () => {
      reject(new Error("Échec du chargement de l'API Google Identity Services"));
    };
    
    document.body.appendChild(script);
  });
}

async function confirmDeleteSelected() {
  if (selectedDocs.size === 0) {
    alert("Aucun élément sélectionné");
    return;
  }

  if (confirm(`Voulez-vous vraiment supprimer ${selectedDocs.size} élément(s) ?`)) {
    await deleteDocs(Array.from(selectedDocs));
    selectedDocs.clear();
    loadData();
  }
}

async function confirmDeleteAll() {
  if (filteredDocs.length === 0) {
    alert("Aucun élément à supprimer");
    return;
  }

  if (confirm(`Voulez-vous vraiment supprimer TOUS les ${filteredDocs.length} éléments ?`)) {
    await deleteDocs(filteredDocs.map(doc => doc._id));
    selectedDocs.clear();
    loadData();
  }
}

async function confirmDelete(docId) {
  const doc = allDocs.find(d => d._id === docId);
  if (doc && isTrackedMagasin(doc.magasin)) { await cancelStockMovement(docId); return; }
  if (confirm("Voulez-vous vraiment supprimer cet élément ?")) {
    await deleteDocs([docId]);
    selectedDocs.delete(docId);
    loadData();
  }
}

async function deleteDocs(docIds) {
  try {
    if (!(await ensureAuthenticatedSession())) throw new Error('Session expirée');
    const docs = await Promise.all(docIds.map(id => localDB.get(id)));
    if (docs.some(doc => !canModifyAccountDocument(doc) || isTrackedMagasin(doc.magasin) || doc.type === 'stock_state')) {
      throw new Error('Suppression interdite pour ce compte');
    }
    const toDelete = docs.map(doc => ({ _id: doc._id, _rev: doc._rev, _deleted: true }));
    const results = await localDB.bulkDocs(toDelete);
    if (results.some(result => result.error)) throw new Error('Suppression partielle ou refusée');
    alert(`${docIds.length} élément(s) supprimé(s) avec succès`);
  } catch (error) {
    console.error("Erreur lors de la suppression:", error);
    alert("Erreur lors de la suppression");
  }
}

function showDetails(docId) {
  const doc = allDocs.find(d => d._id === docId);
  if (!doc || !canViewAccountDocument(doc)) return;
  const cancellation = getCancellation(doc);
  const stockValues = getResolvedStockValues(doc);
  const displayStock = isTrackedMagasin(doc.magasin);
  const coverageDays = displayStock
    ? getCoverageDaysForProduct(doc.code_produit || doc.codeproduit, stockValues.stockActuel)
    : null;

  let detailsHtml = `
    <div class="modal-content purchase-dialog">
      <span class="close-btn">&times;</span>
      <h3 class="purchase-heading">Détails du mouvement</h3><div class="purchase-content">
      ${cancellation ? '<p>Annulé — correction de stock : ' + Number(cancellation.delta) + '</p>' : ''}
      <div class="detail-grid">
        <div class="detail-item"><strong>Date:</strong> ${formatDateForDisplay(doc.created_at || doc._id)}</div>
        <div class="detail-item"><strong>Code Produit:</strong> ${escapeHtml(doc.code_produit || '-')}</div>
        <div class="detail-item"><strong>Désignation:</strong> ${escapeHtml(doc.designation || '-')}</div>
        <div class="detail-item"><strong>Quantité consommée:</strong> ${escapeHtml(doc.quantité_consommee ?? doc.quantite_consommee ?? '-')}</div>
        <div class="detail-item"><strong>Unités:</strong> ${escapeHtml(doc.unites || '-')}</div>
        ${canPurchase() ? `<div class="detail-item"><strong>À commander:</strong> ${escapeHtml(doc.a_commander || '-')}</div>` : ''}
        <div class="detail-item"><strong>Remarques:</strong> ${escapeHtml(doc.remarques || '-')}</div>
        <div class="detail-item"><strong>Magasin:</strong> ${escapeHtml(doc.magasin || '-')}</div>
        <div class="detail-item"><strong>Date de sortie:</strong> ${doc.date_sortie ? formatDateForDisplay(doc.date_sortie) : '-'}</div>
        <div class="detail-item"><strong>Axe 1:</strong> ${escapeHtml(getAxe1Label(doc.axe1))}</div>
        <div class="detail-item"><strong>Axe 2:</strong> ${escapeHtml(doc.axe2 || '-')}</div>
        <div class="detail-item"><strong>Stock actuel:</strong> ${displayStock ? stockValues.stockActuel : '-'}</div>
        <div class="detail-item"><strong>Stock min:</strong> ${displayStock ? stockValues.stockMin : '-'}</div>
        <div class="detail-item"><strong>Stock max:</strong> ${displayStock ? stockValues.stockMax : '-'}</div>
        <div class="detail-item"><strong>Couverture stock:</strong> ${displayStock ? formatCoverageDays(coverageDays) : '-'}</div>
  `;

  if (doc.photos) {
    const photosArray = Array.isArray(doc.photos) ? doc.photos : [doc.photos];
    
    if (photosArray.length > 0 && photosArray[0]) {
      detailsHtml += `<div class="detail-full-width"><strong>Photos:</strong></div>
        <div class="photo-gallery">`;
      
      photosArray.forEach(photo => {
        if (safePhoto(photo)) {
          detailsHtml += `<img src="${escapeHtml(photo)}" alt="Photo stock" class="detail-photo">`;
        }
      });
      
      detailsHtml += `</div>`;
    }
  }

  detailsHtml += `</div></div></div>`;
  
  const modal = modalManager.openModal(detailsHtml);
  modal.querySelector('.close-btn').addEventListener('click', () => modalManager.closeCurrent());
}

function getAxe1Label(axe1) {
  const mappings = {
    'SCT=E260329': 'SCE Informations Sportives',
    'SCT=E272329': 'SCE Support Rédaction',
    'SCT=E370329': 'Maintenance Machines',
    'SCT=E382329': 'Service Rotatives',
    'SCT=E390329': 'Service Expédition',
    'SCT=E500329': 'Direction Vente',
    'SCT=E730329': 'LER Charges',
    'SCT=E736329': 'Service Travaux',
    'SCT=E760329': 'Achats Magasin',
    'SCT=E762329': 'Manutention Papier',
    'SCT=E772329': 'Coursiers',
    'SCT=E860329': 'Cantine',
    'SCT=E359329': 'SMI',
    'Admin': 'Compte Admin',
    "BOB329": "Bobines"
  };
  
  return mappings[axe1] || axe1;
}

async function logout() {
  await window.StockerAuth.logout({ redirectTo: "login.html" });
}

// ATTACHE l'event sur bouton (DOIT être dans setupEventListeners si existant)
document.getElementById('exportXlsxBobinesBtn').addEventListener('click', exportAndSendXlsxBobines);

// Fonction export Excel & envoi mail google pour bobines uniquement
async function exportAndSendXlsxBobines() {
  if (window.StockerAuth.isTest) { alert('Envoi de mail désactivé en test'); return; }
  try {
    if (!checkAuth()) return;

    // Filtre bobines (type 'bobine')
    const bobinesDocs = filteredDocs.filter(doc => doc.type === 'bobine');
    if (!bobinesDocs.length) {
      alert("Aucune donnée à exporter.");
      return;
    }

    await loadGAPI();

    const data = bobinesDocs.map(b => ({
      "Code barre": b.code_produit || b.codeproduit || "",
      "Remarque": b.remarques || ""
    }));
    const ws = XLSX.utils.json_to_sheet(data, { header: ["Code barre", "Remarque"] });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "bobines");

    const wbout = XLSX.write(wb, {bookType:"xlsx", type:"base64"});
    
    // MODIFICATION ICI : Utiliser la date sélectionnée dans le calendrier au lieu de la date du jour
    const dateFilterValue = document.getElementById('dateFilter').value;
    let dateToUse;
    
    if (dateFilterValue) {
      // Si une date est sélectionnée, l'utiliser
      dateToUse = new Date(dateFilterValue);
    } else {
      // Sinon, utiliser la date du jour
      dateToUse = new Date();
    }
    
    const dateStr = formatDateForFilename(dateToUse);
    const filename = `bobines_export_${dateStr}.xlsx`;

    const boundary = "----boundary_" + Math.random().toString(16).substr(2);
    const nl = "\r\n";
    const mimeParts = [
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Veuillez trouver ci-joint l\'export Excel des codes barre bobines (code barre + remarque).',
      '',
      `--${boundary}`,
      'Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      `Content-Disposition: attachment; filename="${filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      chunkSplit(wbout, 76),
      ''
    ];

    // Ajouter les photos comme pièces jointes
    let photoIndex = 1;
    for (const doc of bobinesDocs) {
      if (doc.photos && Array.isArray(doc.photos)) {
        // Récupérer le code produit pour cette bobine spécifique
        const codeProduit = doc.code_produit || doc.codeproduit || "sans-code";
        
        for (const photo of doc.photos) {
          if (photo) {
            // Extraire le base64 si c'est une data URL
            const base64Data = photo.startsWith('data:image') ? photo.split(',')[1] : photo;
            const imageExt = photo.includes('jpeg') || photo.includes('jpg') ? 'jpg' : 'png';
            
            // Nouveau format de nom : photo_[index]_[code_produit].[extension]
            const photoFilename = `photo_${photoIndex}_numero-bobine_${codeProduit}.${imageExt}`;
            
            mimeParts.push(`--${boundary}`);
            mimeParts.push(`Content-Type: image/${imageExt}`);
            mimeParts.push(`Content-Disposition: attachment; filename="${photoFilename}"`);
            mimeParts.push('Content-Transfer-Encoding: base64');
            mimeParts.push('');
            mimeParts.push(chunkSplit(base64Data, 76));
            mimeParts.push('');
            
            photoIndex++;
          }
        }
      }
    }

    mimeParts.push(`--${boundary}--`);

    const rawMessage = [
      `To: ervachats@ervmedia.fr`,
      `Subject: Export Excel Bobines ${dateStr}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      ...mimeParts
    ].join(nl);

    const encodedMessage = toBase64(rawMessage)
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    const client = google.accounts.oauth2.initTokenClient({
      client_id: '283743756981-c3dp88fodaudspddumurobveupvhll7e.apps.googleusercontent.com',
      scope: 'https://www.googleapis.com/auth/gmail.send',
      callback: async (tokenResponse) => {
        try {
          if (tokenResponse.error) throw new Error(tokenResponse.error);

          const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${tokenResponse.access_token}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ raw: encodedMessage })
          });

          if (!response.ok) throw new Error(await response.text());
          alert(`Export Excel Bobines envoyé par mail avec succès : ${filename}`);
        } catch (error) {
          alert(`Erreur lors de l'envoi: ${error.message}`);
        }
      },
      error_callback: (error) => {
        alert("Erreur d'authentification Google");
      }
    });
    client.requestAccessToken();

  } catch (e) {
    alert("Erreur lors de l'export Excel Bobines: " + e.message);
  }
}
function toBase64(str) {
  return btoa(encodeURIComponent(str).replace(/%([0-9A-F]{2})/g, (match, p1) => {
    return String.fromCharCode(parseInt(p1, 16));
  }));
}
function chunkSplit(str, length) {
  return str.match(new RegExp(`.{1,${length}}`, 'g')).join("\r\n");
}




function renderStockOverview() {
  const panel = document.getElementById('stockOverview');
  if (!panel || panel.hidden) return;
  const search = document.getElementById('stockSearch').value.trim().toLowerCase();
  const magasin = document.getElementById('stockMagasin').value;
  const requestedStatus = document.getElementById('stockStatus').value;
  const status = !canPurchase() && requestedStatus === 'bas' ? '' : requestedStatus;
  const visible = allDocs.filter(doc => canViewAccountDocument(doc) && isTrackedMagasin(doc.magasin) && doc.type !== 'bobine' && doc.axe1 !== 'BOB329');
  const rows = buildLatestStockByProduct(visible).map(item => {
    const doc = item.latestDoc;
    const state = getStockStateForCode(item.code)?._conflicts?.length ? 'conflict' : item.stockActuel === 0 ? 'rupture' : item.stockActuel <= item.stockMin ? 'bas' : item.stockMax > 0 && item.stockActuel >= item.stockMax ? 'max' : 'ok';
    return {...item, doc, state};
  }).filter(item => (!magasin || String(item.doc.magasin).trim().toUpperCase() === magasin) &&
    (!search || [item.code, item.doc.designation].some(v => String(v || '').toLowerCase().includes(search))));
  document.getElementById('stockSummary').textContent = rows.length + ' références · ' + rows.filter(x => x.state === 'rupture').length + ' ruptures · ' + rows.filter(x => x.state === 'bas').length + ' stocks bas';
  const tbody = document.getElementById('stockOverviewRows');
  tbody.replaceChildren();
  const labels = {conflict:'Conflit à traiter',rupture:'Rupture', bas:canPurchase()?'À commander':'Stock bas', max:'Max atteint', ok:'Correct'};
  const priority = {conflict:-1,rupture:0,bas:1,ok:2,max:3};
  const shown = rows.filter(x => (!status || x.state === status) && (!canPurchase() || !reorderOnly || reorderProposal(x).needed)).sort((a,b) => priority[a.state]-priority[b.state] || a.code.localeCompare(b.code));
  for (const item of shown) {
    const tr = document.createElement('tr');
    const coverage = getCoverageDaysForProduct(item.code,item.stockActuel,stockCalculationDocs.filter(isConsumptionExport));
    for (const value of [item.doc.code_produit || item.code,item.doc.designation || '',item.doc.magasin,item.doc.unites || '',item.stockActuel,item.stockMin,item.stockMax,formatCoverageDays(coverage),labels[item.state]]) {
      const td = document.createElement('td');
      td.textContent = String(value ?? '');
      tr.appendChild(td);
    }
    tr.lastChild.style.fontWeight = 'bold';
    tr.lastChild.style.color = item.state === 'rupture' ? '#b91c1c' : item.state === 'bas' ? '#a65a00' : '#166534';
    tbody.appendChild(tr);
    if (canPurchase()) {
    const orderCell = document.createElement('td');
    tr.appendChild(orderCell);
    const trackingCell=tr.insertCell();
    try {
    const proposal = reorderProposal(item);
    orderCell.textContent = proposal.invalid ? 'Seuils à vérifier' : proposal.qty === null ? 'Maximum à renseigner' : String(proposal.qty) + ' ' + (item.doc.unites || '');
    if (proposal.needed) orderCell.style.fontWeight = 'bold';
    if (proposal.qty===0 && pendingOrderQuantity(getStockStateForCode(item.code))>0 && ['bas','rupture'].includes(item.state)) tr.cells[8].textContent='Réapprovisionnement en cours';
    renderPurchaseTracking(trackingCell,item);
    } catch (error) { console.error('Affichage réapprovisionnement', error); orderCell.textContent = 'Suivi indisponible'; }
    }
    if (inventoryMode && canInventory()) {
      const td = tr.insertCell();
      const state = getStockStateForCode(item.code);
      if (state && !state._conflicts?.length && !state.pending_movement && canInventory()) {
        const input = document.createElement('input');
        input.type = 'number'; input.min = '0'; input.step = 'any'; input.placeholder = 'À compter'; input.style.width = '90px';
        const draft = inventoryDrafts.get(item.code);
        if (draft) input.value = draft.raw;
        const diff = document.createElement('span');
        const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Valider';
        const refresh = () => {
          const n = Number(input.value);
          const valid = input.value.trim() !== '' && Number.isFinite(n) && n >= 0;
          diff.textContent = valid ? ' Écart : ' + (n-item.stockActuel) : '';
          button.disabled = !valid;
        };
        input.addEventListener('input', () => { inventoryDrafts.set(item.code,{raw:input.value,rev:state._rev}); refresh(); });
        button.addEventListener('click', async () => {
          button.disabled = true;
          try {
            const saved = inventoryDrafts.get(item.code);
            if (!saved) return;
            await validateInventory(item, saved);
            inventoryDrafts.delete(item.code);
            await loadData(); renderStockOverview();
          } catch(error) { alert(error.message); }
          finally { refresh(); }
        });
        td.append(input,diff,button); refresh();
      } else td.textContent = 'État de stock requis';
      const history = Object.values(state?.inventaires || {});
      if (history.length) {
        const details = document.createElement('details');
        const summary = document.createElement('summary'); summary.textContent = 'Historique ('+history.length+')'; details.append(summary);
        for (const entry of history.slice().reverse()) {
          const p = document.createElement('p'); p.textContent = entry.date + ' · ' + entry.stock_avant + ' → ' + entry.stock_apres + ' · ' + entry.motif + ' · ' + entry.compte; details.append(p);
        }
        td.append(details);
      }
    }
  }
  if (!shown.length) {
    const tr = tbody.insertRow();
    const td = tr.insertCell();
    td.colSpan = 9 + (canPurchase() ? 2 : 0) + (inventoryMode && canInventory() ? 1 : 0);
    td.textContent = 'Aucune référence suivie correspondant aux filtres.';
  }
}

function setupStockOverview() {
  const button = document.getElementById('stockOverviewBtn');
  if (!button) return;
  if (isBobinesAccount()) { button.hidden = true; button.style.display = 'none'; return; }
  const panel = document.getElementById('stockOverview');
  const header = panel.querySelector('thead tr');
  const orderHeader = document.createElement('th'); orderHeader.textContent = 'Qté proposée';
  const trackingHeader=document.createElement('th');trackingHeader.textContent='Suivi des commandes';
  panel.querySelector('table').style.minWidth='1150px';
  header.children[1].style.minWidth='240px';
  trackingHeader.style.minWidth='220px';
  const controls = document.createElement('div');
  controls.style.cssText='display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin:12px 0';
  const label = document.createElement('label');
  const check = document.createElement('input'); check.type = 'checkbox';
  label.append(check, ' Réapprovisionnements uniquement');
  check.addEventListener('change', () => { reorderOnly = check.checked; renderStockOverview(); });
  const exportButton = document.createElement('button'); exportButton.type = 'button'; exportButton.style.cssText='padding:8px 12px;border:1px solid #075985;border-radius:6px;background:#075985;color:white;cursor:pointer'; exportButton.textContent = 'Exporter les propositions CSV';
  exportButton.addEventListener('click', exportReorderProposals);
  controls.append(label, exportButton); if(canPurchase()) { header.append(orderHeader, trackingHeader); panel.prepend(controls); } else { panel.querySelector('#stockStatus option[value="bas"]')?.remove(); panel.classList.add('ordinary-stock-view'); }
  if (canInventory()) {
    const toggle = document.createElement('button'); toggle.type = 'button'; toggle.textContent = 'Démarrer un inventaire'; stylePurchaseButton(toggle);
    panel.prepend(toggle);
    toggle.addEventListener('click', () => {
      if (inventoryMode && inventoryDrafts.size && !confirm('Abandonner les comptages non validés ?')) return;
      inventoryMode = !inventoryMode;
      if (!inventoryMode) inventoryDrafts.clear();
      toggle.textContent = inventoryMode ? 'Terminer l’inventaire' : 'Démarrer un inventaire';
      const header = panel.querySelector('thead tr');
      if (inventoryMode) { const th = document.createElement('th'); th.id = 'inventoryHeader'; th.textContent = 'Comptage physique'; header.append(th); }
      else document.getElementById('inventoryHeader')?.remove();
      renderStockOverview();
    });
  }
  button.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    button.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) { renderStockOverview(); panel.scrollIntoView({block:'start'}); }
  });
  for (const id of ['stockSearch','stockMagasin','stockStatus']) {
    document.getElementById(id).addEventListener(id === 'stockSearch' ? 'input' : 'change', renderStockOverview);
  }
}

function getCancellation(doc) {
  const state = getStockStateForCode(doc.code_produit || doc.codeproduit);
  return state?.annulations?.[doc._id] || null;
}

async function cancelStockMovement(id) {
  try {
    if(!(await ensureAuthenticatedSession()))throw Error('Session expirée.');
    const account=accountId();
    const engine=await requireStockEngine();
    const plan=await engine.prepareCancellation(id);
    if(!permissions.canCancel(account,plan.doc)||!isTrackedMagasin(plan.doc.magasin))throw Error('Annulation interdite : contactez le magasin ou Admin.');
    const reason=prompt('Motif obligatoire de l’annulation :');
    if(!reason||!reason.trim())return;
    if(!confirm('Annuler ce mouvement ? Stock : '+plan.before+' → '+plan.after))return;
    if(accountId()!==account||!await getStockEngineForWrite())throw Error('Session expirée.');
    await engine.commitCancellation(plan,reason,account);
    await loadData();
    alert('Mouvement annulé. Stock corrigé sur la base de référence.');
  }catch(error){alert(error.status===409?'Le stock a changé : rechargez et confirmez de nouveau.':error.message||'Annulation impossible');}
}

let inventoryMode = false;
const inventoryDrafts = new Map();
function canInventory() {
  return permissions.canInventory(accountId());
}
function canPurchase() {
  return permissions.canPurchase(accountId());
}
async function validateInventory(item,draft) {
  if(!canInventory()||!canViewAccountDocument(item.doc)||!isTrackedMagasin(item.doc.magasin))throw Error('Inventaire interdit.');
  await requireOnlineAdmin();
  const physical=Number(draft.raw);
  if(!draft.raw.trim()||!Number.isFinite(physical)||physical<0)throw Error('Quantité invalide.');
  const engine=await requireStockEngine();
  const state=await engine.settle(item.code);
  if(!state||state._rev!==draft.rev)throw Error('Stock modifié depuis le comptage : rechargez et recomptez.');
  const before=Number(state.stock_actuel);
  if(!Number.isFinite(before)||before<0)throw Error('Stock invalide.');
  const reason=prompt('Motif ou référence de l’inventaire :','Inventaire physique');
  if(!reason||!reason.trim())throw Error('Validation abandonnée.');
  if(!confirm('Valider le comptage : '+before+' → '+physical+' ?'))throw Error('Validation abandonnée.');
  await requireOnlineAdmin();
  await engine.inventory(item.code,draft.rev,physical,reason,accountId());
}

let reorderOnly = false;
function reorderProposal(item) {
  if(getStockStateForCode(item.code)?._conflicts?.length||getStockStateForCode(item.code)?.pending_movement)return {needed:false,qty:null,invalid:true};
  const {stockActuel:a,stockMin:min,stockMax:max} = item;
  if (![a,min,max].every(Number.isFinite) || a<0 || min<0 || max<0 || (max>0 && max<min)) return {needed:true,qty:null,invalid:true};
  const pending = pendingOrderQuantity(getStockStateForCode(item.code));
  const needed = a===0 || a<=min;
  return {needed,qty:needed ? (max>0 ? Math.max(0,Number((max-a-pending).toFixed(8))) : null) : 0,invalid:false};
}
async function exportReorderProposals() {
  if (!canPurchase()) { alert('Fonction réservée au compte Admin'); return; }
  try {
    await requireOnlineAdmin();
    await loadData();
    const search = document.getElementById('stockSearch').value.trim().toLowerCase();
    const magasin = document.getElementById('stockMagasin').value;
    const status = document.getElementById('stockStatus').value;
    const items = buildLatestStockByProduct(allDocs.filter(d=>canViewAccountDocument(d)&&isTrackedMagasin(d.magasin)&&d.type!=='bobine'&&d.axe1!=='BOB329')).filter(x=>{
      const d=x.latestDoc;
      const state=x.stockActuel===0?'rupture':x.stockActuel<=x.stockMin?'bas':x.stockMax>0&&x.stockActuel>=x.stockMax?'max':'ok';
      return (!status||state===status)&&(!magasin||String(d.magasin).trim().toUpperCase()===magasin)&&(!search||[x.code,d.designation].some(v=>String(v||'').toLowerCase().includes(search)))&&reorderProposal(x).needed;
    });
    if (!items.length) {alert('Aucune proposition pour ces filtres');return;}
    const cell = v => {let t=String(v??'');if (/^[\s]*[=+@-]/.test(t)) t="'"+t;return '"'+t.replace(/"/g,'""')+'"';};
    const lines=[['Code','Désignation','Magasin','Unité','Stock actuel','Minimum','Maximum','Quantité proposée','Observation']];
    for(const x of items){const p=reorderProposal(x);lines.push([x.latestDoc.code_produit||x.code,x.latestDoc.designation,x.latestDoc.magasin,x.latestDoc.unites,x.stockActuel,x.stockMin,x.stockMax,p.qty,p.invalid?'Seuils incohérents':p.qty===null?'Maximum à renseigner':'Proposition nette des demandes en cours, à vérifier']);}
    const url=URL.createObjectURL(new Blob(['\uFEFF'+lines.map(l=>l.map(cell).join(';')).join('\r\n')],{type:'text/csv;charset=utf-8'}));
    const a=document.createElement('a');a.href=url;a.download='propositions_reapprovisionnement_'+formatDateForFilename(new Date())+'.csv';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
  } catch(e){alert('Export impossible : '+e.message);}
}

function pendingOrderQuantity(state){
  return Object.values(state?.demandes_achat||{}).reduce((sum,o)=>{if(!o||o.statut==='annulee')return sum;const remaining=Number(o.quantite)-Number(o.recu||0);return sum+(Number.isFinite(remaining)?Math.max(0,remaining):0);},0);
}
function renderPurchaseTracking(cell,item){
  const state=getStockStateForCode(item.code);
  for(const [id,o] of Object.entries(state?.demandes_achat||{})){
    const line=document.createElement('div');
    const remaining=Math.max(0,o.quantite-(o.recu||0));
    line.style.cssText='padding:8px;margin:4px 0;border:1px solid #d5e0e7;border-radius:6px;text-align:left';
    line.textContent=(o.statut==='annulee'?'Annulée':remaining===0?'Réceptionnée':o.statut==='commandee'?'En attente de livraison':'Demande envoyée')+' · '+(o.recu||0)+'/'+o.quantite+' reçues · reste '+remaining;
    if(canPurchase()&&remaining>0&&o.statut!=='annulee'){
      for(const [label,action] of [['Confirmer commande','commandee'],['Affecter une entrée','reception'],['Annuler demande','annulee']]){
        if(action==='commandee'&&o.statut==='commandee')continue;
        const b=document.createElement('button');b.type='button';b.textContent=label;stylePurchaseButton(b,action==='annulee');b.onclick=()=>updatePurchaseTracking(item,id,action);line.append(b);
      }
    }
    cell.append(line);
  }
}
async function updatePurchaseTracking(item,id,action){
  try{
    if(!canPurchase()||!canViewAccountDocument(item.doc))throw Error('Accès interdit');
    await requireOnlineAdmin();
    const engine=await requireStockEngine();
    const state=await engine.settle(item.code);
    if(!state)throw Error('État de stock introuvable.');
    const o=state.demandes_achat?.[id];if(!o||o.statut==='annulee'||o.recu>=o.quantite)throw Error('Demande clôturée');
    const next={...o};
    if(action==='reception'){
      const candidates=allDocs.filter(d=>canViewAccountDocument(d)&&normalizeProductCode(d.code_produit||d.codeproduit)===item.code&&d.type_mouvement==='entree'&&!state.annulations?.[d._id]&&stockEngine.createdTime(d)>=Date.parse(o.date));
      const used=new Set(Object.values(state.demandes_achat).flatMap(x=>x.entrees||[]));
      const available=candidates.filter(d=>!used.has(d._id));
      if(!available.length)throw Error('Enregistrez d’abord une entrée de ce produit dans le formulaire principal.');
      const entry=await choosePurchaseReceipt(available,Number(o.quantite)-Number(o.recu||0));
      if(!entry)return;
      const qty=Number(entry.quantite_receptionnee);
      if(!Number.isFinite(qty)||qty<=0||qty>o.quantite-o.recu)throw Error('Quantité supérieure au reste attendu ou invalide');
      next.recu=(o.recu||0)+qty;next.entrees=[...(o.entrees||[]),entry._id];next.statut=next.recu===next.quantite?'receptionnee':'commandee';
    }else{if(!confirm(action==='annulee'?'Annuler le reste de la demande ?':'Confirmer la commande fournisseur ?'))return;next.statut=action;}
    await requireOnlineAdmin();
    await engine.updateMetadata(item.code,state._rev,fresh=>({...fresh.demandes_achat,[id]:next}));await loadData();renderStockOverview();
  }catch(e){alert(e.message);}
}

function stylePurchaseButton(button,secondary=false){
  button.style.cssText='padding:7px 10px;margin:4px;border:1px solid #075985;border-radius:5px;background:'+(secondary?'white':'#075985')+';color:'+(secondary?'#075985':'white')+';cursor:pointer;font-size:12px';
}
function choosePurchaseReceipt(entries,remaining){
  return new Promise(resolve=>{
    const dialog=document.createElement('dialog');dialog.className='purchase-dialog';
    const title=document.createElement('h2');title.className='purchase-heading';title.id='receipt-dialog-title';title.textContent='Sélectionner une réception';dialog.setAttribute('aria-labelledby',title.id);dialog.append(title);
    const content=document.createElement('div');content.className='purchase-content';dialog.append(content);
    const info=document.createElement('p');info.className='purchase-intro';info.textContent='Reste à recevoir : '+remaining+' unités. Le stock a déjà été mis à jour lors de la saisie de l’entrée.';content.append(info);
    let selected=null;
    const validate=document.createElement('button');validate.type='button';validate.className='purchase-send';validate.textContent='Affecter la réception';validate.disabled=true;
    for(const entry of entries){
      const label=document.createElement('label');label.className='purchase-line receipt-line';
      const radio=document.createElement('input');radio.type='radio';radio.name='purchaseReceipt';radio.disabled=!(Number(entry.quantite_receptionnee)>0&&Number(entry.quantite_receptionnee)<=remaining);
      const detail=document.createElement('span');detail.className='purchase-product';
      const name=document.createElement('strong');name.textContent=entry.quantite_receptionnee+' unités — '+getDocDate(entry).toLocaleString('fr-FR');
      const meta=document.createElement('span');meta.className='purchase-meta';meta.textContent='BL : '+(entry.numero_bl||'Non renseigné')+' · Fournisseur : '+(entry.fournisseur||'Non renseigné')+(radio.disabled?' · Quantité incompatible':'');
      detail.append(name,meta);radio.onchange=()=>{selected=entry;validate.disabled=false;};label.append(radio,detail);content.append(label);
    }
    const actions=document.createElement('div');actions.className='purchase-actions';dialog.append(actions);
    const cancel=document.createElement('button');cancel.type='button';cancel.className='purchase-close';cancel.textContent='Fermer';cancel.onclick=()=>dialog.close();
    validate.onclick=()=>{dialog.returnValue='selected';dialog.close();};
    actions.append(cancel,validate);dialog.addEventListener('close',()=>{resolve(dialog.returnValue==='selected'?selected:null);dialog.remove();},{once:true});document.body.append(dialog);dialog.showModal();
  });
}

