// Variables globales
let excelData = [];
let imageFiles = [];
let qrReader = null;
let isSubmitting = false;
let currentAccount = null;
const permissions = window.StockerPermissions;
const stockEngine = window.StockerStock;
let stockQueue = null;
const STOCK_STATE_PREFIX = "stock_state::";
const COUCHDB_BASE_URL = window.StockerAuth.COUCHDB_BASE_URL;
const COUCHDB_DB_URL = `${COUCHDB_BASE_URL}/stocks`;

// Configuration PouchDB
const localDB = new PouchDB(window.StockerAuth.localDbName);
let remoteDB = null;
let syncHandler = null;

function updateSubmitStatus(state, message) {
  const statusBox = document.getElementById("submitStatus");
  const statusText = document.getElementById("submitStatusText");
  if (!statusBox || !statusText) return;

  statusBox.classList.remove("hidden", "is-pending", "is-syncing", "is-ok", "is-warning", "is-error");
  statusBox.classList.add(state);
  statusText.textContent = message;
}

function hideSubmitStatus() {
  const statusBox = document.getElementById("submitStatus");
  const statusText = document.getElementById("submitStatusText");
  if (!statusBox || !statusText) return;

  statusBox.classList.add("hidden");
  statusBox.classList.remove("is-pending", "is-syncing", "is-ok", "is-warning", "is-error");
  statusText.textContent = "";
}

// CouchDB est la référence en production ; PouchDB est la référence en test.
async function getStockEngineForWrite() {
  const account=window.StockerAuth.getCurrentSession().accountId;
  if (!permissions.isStandardAccount(account) || account!==currentAccount) return null;
  if (!window.StockerAuth.isTest && (navigator.onLine===false || !await window.StockerAuth.verifyOnlineSession(account))) return null;
  return stockEngine.createEngine(window.StockerAuth.isTest ? localDB : setupRemoteDB());
}
async function refreshCommittedStock(results) {
  if (window.StockerAuth.isTest) return;
  const ids=[...new Set(results.flatMap(result=>[result.record._id,stockEngine.stateId(result.record.code_produit)]))];
  try {await localDB.replicate.from(setupRemoteDB(),{doc_ids:ids});}
  catch(error){console.warn('Le stock est confirmé sur CouchDB, mais le cache local reste à actualiser.',error);}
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

async function handleSyncAuthError() {
  const restored = await window.StockerAuth.tryRestoreRemoteSession(window.StockerAuth.sessionStore.getItem("currentAccount"));
  if (!restored && navigator.onLine !== false) {
    alert("Session CouchDB expirée. Veuillez vous reconnecter.");
    await logout();
  }
}

function startSync() {
  if (window.StockerAuth.isTest) return;
  if (syncHandler) return;

  syncHandler = localDB.sync(setupRemoteDB(), { live: true, retry: true, push:{filter:stockEngine.pushFilter} })
    .on("error", async (error) => {
      console.error("Erreur de synchronisation :", error);
      if (error && (error.status === 401 || error.name === "unauthorized")) {
        await handleSyncAuthError();
      }
    });
}

async function ensureAuthenticatedSession() {
  return window.StockerAuth.ensureAuthenticatedSession({ redirectTo: "login.html" });
}

// Fonction utilitaire pour la date
function formatToDateTimeLocal(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

function updateSortieDate() {
  document.getElementById("date_sortie").value = formatToDateTimeLocal(new Date());
}

function normalizeProductCode(code) {
  return String(code || "").trim().toLowerCase();
}

function parseNonNegativeNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === "") return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return number;
}

function getNumberFromRow(row, keys = [], fallback = 0) {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null && row[key] !== "") {
      const parsed = Number(row[key]);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }
  return fallback;
}

function getStockStateDocId(code) {
  return `${STOCK_STATE_PREFIX}${normalizeProductCode(code)}`;
}

function setStockFields({ stockActuel, stockMin, stockMax }) {
  document.getElementById("stock_actuel").value = String(stockActuel);
  document.getElementById("stock_min").value = String(stockMin);
  document.getElementById("stock_max").value = String(stockMax);
  updateCommanderFieldFromStock();
}

function getStockStatus(stockActuel, stockMin, stockMax, quantiteConsommee) {
  const stockApres = Math.max(0, stockActuel - quantiteConsommee);
  const isMaxReached = stockMax > 0 && stockApres >= stockMax;
  const safetyZone = stockMax > stockMin ? Math.max(1, Math.round((stockMax - stockMin) * 0.2)) : 1;
  const isNearMin = stockApres > stockMin && stockApres <= stockMin + safetyZone;

  if (stockApres === 0) {
    return {
      alertClass: "is-critical",
      shouldOrder: true,
      message: "Rupture de stock: stock à 0 après déstockage."
    };
  }

  if (stockApres <= stockMin) {
    return {
      alertClass: "is-critical",
      shouldOrder: true,
      message: `Stock bas: seuil minimum atteint (${stockApres} <= ${stockMin}).`
    };
  }

  if (isMaxReached) {
    return {
      alertClass: "is-max",
      shouldOrder: false,
      message: "Stock maximum atteint."
    };
  }

  if (isNearMin) {
    return {
      alertClass: "is-warning",
      shouldOrder: false,
      message: `Vigilance: stock proche du minimum (${stockApres}).`
    };
  }

  return {
    alertClass: "is-ok",
    shouldOrder: false,
    message: `Stock correct: ${stockApres} unité(s) restantes.`
  };
}

function updateStockAlert(status) {
  const alertBox = document.getElementById("stockAlert");
  if (!alertBox) return;

  alertBox.className = `stock-alert ${status.alertClass}`;
  alertBox.textContent = "Estimation avant validation : " + status.message;
}

function updateCommanderFieldFromStock() {
  const stockActuel = parseNonNegativeNumber(document.getElementById("stock_actuel").value);
  const stockMin = parseNonNegativeNumber(document.getElementById("stock_min").value);
  const stockMax = parseNonNegativeNumber(document.getElementById("stock_max").value);
  const quantiteConsommee = parseNonNegativeNumber(document.getElementById("quantité_consommee").value);
  const entree = document.getElementById('type_mouvement').value === 'entree';
  const regularisation = document.getElementById('type_mouvement').value === 'regularisation';
  const status = getStockStatus(regularisation ? quantiteConsommee : entree ? stockActuel + quantiteConsommee : stockActuel, stockMin, stockMax, entree || regularisation ? 0 : quantiteConsommee);
  document.getElementById("a_commander").value = status.shouldOrder ? "Oui" : "Non";
  updateStockAlert(status);
}

let stockLoadSequence = 0;
let loadedStockCode = '';
let existingStock = false;
let loadedThresholds = null;
let loadedSnapshot = null;

function refreshStockLock() {
  const correction = document.getElementById('type_mouvement').value === 'regularisation';
  const field = document.getElementById('stock_actuel');
  field.readOnly = existingStock || correction || loadedStockCode !== normalizeProductCode(document.getElementById('code_produit').value);
  field.title = field.readOnly ? 'Stock calculé : utilisez une entrée, une sortie ou une régularisation.' : 'Stock initial du nouveau produit';
}

async function readExistingStock(code) {
  if (!window.StockerAuth.isTest && navigator.onLine!==false && !window.StockerAuth.isOfflineSession()) {
    try {
      const current=await stockEngine.createEngine(setupRemoteDB()).readState(code);
      if(current)return current;
    } catch(error) {
      if(error.blocked)throw error;
      console.warn('Lecture distante indisponible : cache local.',error);
    }
  }
  try {
    const cached=await localDB.get(getStockStateDocId(code),{conflicts:true});
    if(cached._conflicts?.length) throw Error('Conflit de stock local : contactez Admin.');
    return cached;
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  const result = await localDB.allDocs({include_docs:true});
  return result.rows.map(row => row.doc).filter(doc => doc && doc.type !== 'stock_state' && doc.type !== 'bobine' && doc.axe1 !== 'BOB329' && !String(doc._id).startsWith('_design') && normalizeProductCode(doc.code_produit || doc.codeproduit) === code)
    .sort((a,b) => new Date(b.date_sortie || b._id) - new Date(a.date_sortie || a._id))[0] || null;
}

async function loadStockStateForCode(code, excelRow = null) {
  const seq = ++stockLoadSequence;
  const normalizedCode = normalizeProductCode(code);
  loadedStockCode = '';
  loadedThresholds = null;
  loadedSnapshot = null;
  existingStock = true;
  refreshStockLock();
  const fallback = {
    stockActuel: excelRow ? getNumberFromRow(excelRow, ["Stock", "Stock Actuel", "Stock_Actuel", "Stock actuel", "Stock initial"], 0) : 0,
    stockMin: excelRow ? getNumberFromRow(excelRow, ["Stock Min", "Stock_Min", "Stock minimum"], 0) : 0,
    stockMax: excelRow ? getNumberFromRow(excelRow, ["Stock Max", "Stock_Max", "Stock maximum"], 0) : 0
  };
  try {
    const state = normalizedCode ? await readExistingStock(normalizedCode) : null;
    if (seq !== stockLoadSequence || normalizedCode !== normalizeProductCode(document.getElementById('code_produit').value)) return;
    existingStock = !!state;
    loadedStockCode = normalizedCode;
    const values = state ? {
      stockActuel: parseNonNegativeNumber(state.stock_actuel ?? state.stock_apres, fallback.stockActuel),
      stockMin: parseNonNegativeNumber(state.stock_min, fallback.stockMin),
      stockMax: parseNonNegativeNumber(state.stock_max, fallback.stockMax)
    } : fallback;
    loadedThresholds = {stockMin: values.stockMin, stockMax: values.stockMax};
    loadedSnapshot={before:values.stockActuel,min:values.stockMin,max:values.stockMax,
      rev:state?.type==='stock_state'?state._rev:null,sequence:state?.type==='stock_state'?(state.stock_event_seq??null):null};
    setStockFields(values);
    refreshStockLock();
  } catch (error) {
    console.error('Erreur lecture du stock', error);
    if (seq === stockLoadSequence) { loadedStockCode = ''; loadedSnapshot=null; refreshStockLock(); updateSubmitStatus('is-error',error.message||'Lecture du stock impossible.'); }
  }
}

const destinationServices = {"SCT=E260329":"SCE Informations Sportives","SCT=E272329":"SCE Support Rédaction","SCT=E370329":"Maintenance Machines","SCT=E382329":"Service Rotatives","SCT=E390329":"Service Expédition","SCT=E500329":"Direction Vente","SCT=E730329":"LER Charges","SCT=E736329":"Service Travaux","SCT=E760329":"Achats Magasin","SCT=E762329":"Manutention Papier","SCT=E772329":"Coursiers","SCT=E860329":"Cantine","SCT=E359329":"SMI"};
function canChooseService() { return permissions.canChooseService(currentAccount); }
function setupDestinationService() {
  const select=document.getElementById('axe1');
  select.replaceChildren();
  const services=canChooseService()?{...destinationServices,...(currentAccount==='Admin'?{Admin:'Compte Admin'}:{})}:{[currentAccount]:destinationServices[currentAccount]||currentAccount};
  for(const [code,name] of Object.entries(services)) { const option=new Option(name,code); option.defaultSelected=code===currentAccount; select.add(option); }
  select.value=currentAccount;
  select.disabled=!canChooseService();
}
function updateUIForUserRole() {
  const adminLink = document.getElementById('adminLink');
  
  if (currentAccount) {
    adminLink.style.display = 'block';
    adminLink.textContent = canChooseService() ? '📊 Voir les enregistrements des services' : '📊 Voir mes enregistrements';
    // Ajout du paramètre fromIndex
    adminLink.href = `admin.html?fromIndex=true&account=${encodeURIComponent(currentAccount)}`;
  } else {
    adminLink.style.display = 'none';
  }
}

function initializeVoiceInputSupport() {
  if (!window.VoiceInputEnhancer) return;

  window.VoiceInputEnhancer.attach("#designation", {
    lang: "fr-FR",
    ariaLabel: "Dicter la designation"
  });

  window.VoiceInputEnhancer.attach("#unites", {
    lang: "fr-FR",
    ariaLabel: "Dicter l'unite"
  });

  window.VoiceInputEnhancer.attach("#remarques", {
    lang: "fr-FR",
    ariaLabel: "Dicter les remarques"
  });
}

async function logout() {
  await window.StockerAuth.logout({ redirectTo: "login.html" });
}

// Gestion de la session
window.addEventListener("DOMContentLoaded", async () => {
  currentAccount = window.StockerAuth.sessionStore.getItem('currentAccount');

  if (!(await ensureAuthenticatedSession())) {
    return;
  }

  currentAccount = window.StockerAuth.sessionStore.getItem("currentAccount");

  window.addEventListener("online", async () => {
    await window.StockerAuth.tryRestoreRemoteSession(currentAccount);
  });

  if (!permissions.isStandardAccount(currentAccount)) {
    window.location.href = permissions.isBobines(currentAccount) ? 'bobines.html' : 'login.html';
    return;
  }
  if (!window.StockerAuth.isTest) { setupRemoteDB(); startSync(); }
  stockQueue=window.StockerQueue.attach({localDbName:window.StockerAuth.localDbName,
    getAccount:()=>window.StockerAuth.getCurrentSession().isAuthenticated?window.StockerAuth.getCurrentSession().accountId:null,
    getEngine:getStockEngineForWrite,onCommitted:async results=>{
      await refreshCommittedStock(results);
      updateSubmitStatus('is-ok',results.length+' mouvement(s) confirmé(s) dans le stock de référence'+(window.StockerAuth.isTest?' (test).':'.'));
    },onError:error=>{console.error('File de stock',error);updateSubmitStatus('is-warning','File en attente : '+error.message);}});
  const movement = document.getElementById('type_mouvement');
  const allowed = true;
  const orderEnabled = permissions.canPurchase(currentAccount);
  const orderGroup = document.getElementById('orderFieldGroup');
  orderGroup.hidden = !orderEnabled;
  orderGroup.style.display = orderEnabled ? '' : 'none';
  document.getElementById('a_commander').disabled = !orderEnabled;

  document.getElementById('movementGroup').hidden = !allowed;
  document.getElementById('movementGroup').style.display = allowed ? '' : 'none';
  movement.disabled = !allowed;
  function refreshMovement() {
    const entry = allowed && movement.value === 'entree';
    document.getElementById('receiptFields').hidden = !entry;
    document.getElementById('receiptFields').style.display = entry ? '' : 'none';
    const correction = allowed && movement.value === 'regularisation';
    document.querySelector('label[for="quantité_consommee"]').textContent = correction ? 'Stock physique constaté' : entry ? 'Quantité réceptionnée' : 'Quantité consommée';
    document.getElementById('quantité_consommee').min = correction ? '0' : '1';
    refreshStockLock();
    document.getElementById('stock_min').readOnly = correction || !permissions.canEditThresholds(currentAccount);
    document.getElementById('stock_max').readOnly = correction || !permissions.canEditThresholds(currentAccount);
    updateCommanderFieldFromStock();
  }
  movement.addEventListener('change', refreshMovement);
  document.getElementById('stockForm').addEventListener('reset', () => setTimeout(refreshMovement, 0));
  refreshMovement();
  // Mise à jour de l'interface utilisateur
  setupDestinationService();
  updateUIForUserRole(); 
  updateUserInterface();
  initializeVoiceInputSupport();
  hideSubmitStatus();
  
  // Chargement des données Excel
  loadExcelData();

 const logoutBtn = document.getElementById('logoutBtn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', logout);
  }  
});

function updateUserInterface() {
  const currentAccount = window.StockerAuth.sessionStore.getItem('currentAccount');
  const currentServiceName = window.StockerAuth.sessionStore.getItem('currentServiceName') || getAxe1Label(currentAccount);
  
  // Mettre à jour l'affichage du compte
  document.getElementById('currentUserLabel').textContent = currentServiceName;
  
  // Afficher le bouton Retour seulement si nécessaire
  const backBtn = document.getElementById('backBtn');
  if (backBtn) {
    backBtn.style.display = currentAccount === 'Admin' ? 'none' : 'block';
  }
}

// Chargement Excel (reste identique)
function loadExcelData() {
  fetch("stocker_temp.xlsx")
    .then((r) => r.arrayBuffer())
    .then((data) => {
      const workbook = XLSX.read(data, { type: "array" });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      excelData = XLSX.utils.sheet_to_json(sheet);
      
      const designationList = document.getElementById("designationList");
      designationList.innerHTML = '';
      
      const codeList = document.getElementById("codeProduitList");
      codeList.innerHTML = '';
      
      const designations = new Set();
      const codes = new Set();
      
      excelData.forEach((row) => {
        const designation = row["Désignation:"] || row["Désignation"];
        if (designation) designations.add(String(designation).trim());
        
        const code = row["Code_Produit"];
        if (code) codes.add(String(code).trim());
      });
      
      designations.forEach(designation => {
        const option = document.createElement("option");
        option.value = designation;
        designationList.appendChild(option);
      });
      
      codes.forEach(code => {
        const option = document.createElement("option");
        option.value = code;
        codeList.appendChild(option);
      });
      
      // Gestion du mode de scan (Bluetooth par défaut)
      const mode = document.getElementById("modeScan");
      const qrDiv = document.getElementById("qr-reader");
      
      mode.value = "bluetooth";
      qrDiv.classList.remove("active");
      focusScannerInput();
      
      mode.onchange = () => {
        if (mode.value === "camera") {
          initQRScanner();
        } else {
          stopQRScanner();
          focusScannerInput();
        }
      };
      
      setupEventListeners();
      resetForm();
    })
    .catch((e) => {
      console.error("Erreur chargement Excel :", e);
      alert("Erreur lors du chargement du fichier Excel");
    });
}

// Remplissage du formulaire (reste identique)
async function fillFormFromExcel(match) {
  const map = {
    "Code_Produit": "code_produit",
    "Désignation:": "designation",
    "Désignation": "designation",
    "Quantité_Consommée": "quantité_consommee",
    "unité(s)": "unites",
    "A Commander": "a_commander",
    "Remarques:": "remarques",
    "Magasin": "magasin"
  };

  for (const [excelKey, formId] of Object.entries(map)) {
    if (match[excelKey] !== undefined && document.getElementById(formId)) {
      document.getElementById(formId).value = match[excelKey];
    }
  }

  setStockFields({
    stockActuel: getNumberFromRow(match, ["Stock_Actuel", "Stock Actuel", "Stock actuel", "Stock"], 0),
    stockMin: getNumberFromRow(match, ["Stock_Min", "Stock Min", "Stock minimum"], 0),
    stockMax: getNumberFromRow(match, ["Stock_Max", "Stock Max", "Stock maximum"], 0)
  });

  document.getElementById("axe2").value = "SUP=SEMPQRLER";
  updateSortieDate();

  await loadStockStateForCode(document.getElementById("code_produit").value, match);
}

// Écouteurs d'événements (reste identique)
function setupEventListeners() {
  ["stock_actuel", "stock_min", "stock_max", "quantité_consommee"].forEach((fieldId) => {
    document.getElementById(fieldId).addEventListener("input", updateCommanderFieldFromStock);
  });

  document.getElementById("code_produit").addEventListener("input", function() {
    const codeValue = normalizeProductCode(this.value);
    if (codeValue) {
      const match = excelData.find(
        (row) => normalizeProductCode(row["Code_Produit"]) === codeValue
      );
      if (match) {
        fillFormFromExcel(match);
      } else {
        updateSortieDate();
        loadStockStateForCode(codeValue);
      }
    } else {
      updateSortieDate();
      loadStockStateForCode("");
    }
  });

  document.getElementById("designation").addEventListener("input", function() {
    const val = String(this.value).trim().toLowerCase();
    const match = excelData.find(
      (row) => (row["Désignation:"] || row["Désignation"] || "").toLowerCase() === val
    );
    if (match) {
      fillFormFromExcel(match);
    } else {
      updateSortieDate();
    }
  });
}

// Scanner QR (reste identique)
function initQRScanner() {
  const qrDiv = document.getElementById("qr-reader");
  qrDiv.classList.add("active");
  if (Html5Qrcode.getCameras().then) {
    Html5Qrcode.getCameras()
      .then(devices => {
        if (devices && devices.length) {
          qrReader = new Html5Qrcode("qr-reader");
          qrReader.start(
            { facingMode: "environment" },
            { fps: 10, qrbox: { width: 250, height: 250 } },
            (text) => {
              if (!isSubmitting) {
                const codeInput = document.getElementById("code_produit");
                codeInput.value = text;
                // Déclencher l'événement input pour remplir les autres champs
                codeInput.dispatchEvent(new Event("input", { bubbles: true }));
              }
            },
            (err) => console.warn("QR error", err)
          ).catch((err) => console.error("QR init error", err));
        }
      })
      .catch(err => console.error("Camera access error:", err));
  }
}

function focusScannerInput() {
  document.getElementById("code_produit").focus();
}

function restoreSelectedScanMode() {
  const mode = document.getElementById("modeScan");
  if (mode && mode.value === "camera") {
    initQRScanner();
    return;
  }

  stopQRScanner();
  focusScannerInput();
}

function stopQRScanner() {
  if (qrReader) {
    qrReader.stop().catch(err => console.error("Failed to stop QR scanner", err));
  }
  const qrDiv = document.getElementById("qr-reader");
  qrDiv.classList.remove("active");
}

// Gestion des photos (reste identique)
function compresserImage(file, callback) {
  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = 800;
      canvas.height = (img.height / img.width) * 800;
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(callback, "image/jpeg", 0.7);
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

function updatePhotoCount() {
  document.getElementById("photoCount").textContent = imageFiles.length;
}

function handleFiles(fileList) {
  const files = Array.from(fileList);
  if (imageFiles.length + files.length > 3) {
    alert("Maximum 3 photos !");
    return;
  }

  files.forEach((file) => {
    if (!file.type.startsWith("image/")) return;
    compresserImage(file, (blob) => {
      imageFiles.push(blob);
      const reader = new FileReader();
      reader.onload = (e) => {
        const wrapper = document.createElement("div");
        wrapper.className = "preview-image";

        const img = document.createElement("img");
        img.src = e.target.result;

        const removeBtn = document.createElement("button");
        removeBtn.className = "remove-button";
        removeBtn.textContent = "x";

        removeBtn.addEventListener("click", () => {
          const idx = Array.from(document.getElementById("previewContainer").children).indexOf(wrapper);
          if (idx !== -1) {
            imageFiles.splice(idx, 1);
            wrapper.remove();
            updatePhotoCount();
          }
        });

        wrapper.appendChild(img);
        wrapper.appendChild(removeBtn);
        document.getElementById("previewContainer").appendChild(wrapper);
        updatePhotoCount();
      };
      reader.readAsDataURL(blob);
    });
  });
}

// Écouteurs pour les photos (reste identique)
document.getElementById("cameraInput").addEventListener("change", (e) => handleFiles(e.target.files));
document.getElementById("galleryInput").addEventListener("change", (e) => handleFiles(e.target.files));
document.getElementById("takePhotoBtn").addEventListener("click", () => document.getElementById("cameraInput").click());
document.getElementById("chooseGalleryBtn").addEventListener("click", () => document.getElementById("galleryInput").click());

// Soumission : d'abord conservation locale durable, puis validation sur la base de référence.
document.getElementById("stockForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (isSubmitting) return;
  isSubmitting = true;
  stopQRScanner();
  let queued = false;
  try {
    if (!stockQueue || !permissions.isStandardAccount(currentAccount) || !(await ensureAuthenticatedSession()) ||
        window.StockerAuth.getCurrentSession().accountId!==currentAccount) throw Error('Veuillez vous authentifier.');
    const form=new FormData(e.target);
    const codeProduit=String(form.get('code_produit')||'').trim();
    const normalizedCode=normalizeProductCode(codeProduit);
    if (!normalizedCode || loadedStockCode!==normalizedCode || !loadedSnapshot) throw Error('Chargez le stock du produit avant de saisir le mouvement.');
    const expected={...loadedSnapshot};
    const raw=String(form.get('quantité_consommee')??'').trim();
    const quantity=Number(raw);
    const type=String(form.get('type_mouvement')||'');
    if (!['sortie','entree','regularisation'].includes(type)) throw Error('Type de mouvement invalide.');
    if (!raw || !Number.isFinite(quantity) || quantity<0 || (type!=='regularisation' && quantity<=0)) throw Error('Quantité invalide.');
    const readNumber=(name)=>{const value=String(form.get(name)??'').trim();const n=Number(value);if(!value||!Number.isFinite(n)||n<0)throw Error('Valeur de stock invalide.');return n;};
    const stockActuel=readNumber('stock_actuel');
    const stockMin=readNumber('stock_min');
    const stockMax=readNumber('stock_max');
    const changeThresholds=stockMin!==expected.min||stockMax!==expected.max;
    if(existingStock&&stockActuel!==expected.before) throw Error('Le stock actuel est calculé : rechargez le produit.');
    if(stockMin>stockMax)throw Error('Le stock minimum ne peut pas dépasser le maximum.');
    if(changeThresholds&&(!permissions.canEditThresholds(currentAccount)||!await window.StockerAuth.verifyOnlineSession(currentAccount)))throw Error('Modification des seuils réservée à Admin connecté en ligne.');
    const regularisation=type==='regularisation';
    const reason=String(form.get('remarques')||'').trim();
    if(regularisation){
      if(!expected.rev||changeThresholds||!reason||quantity===stockActuel)throw Error('La régularisation nécessite un état de stock, un comptage différent et un motif.');
      if(!confirm('Confirmer le comptage physique de '+stockActuel+' à '+quantity+' ? Il sera refusé si le stock a changé avant validation.'))return;
    }
    const destination=permissions.canChooseService(currentAccount)?String(form.get('axe1')||''):currentAccount;
    if(!permissions.canSelectDestination(currentAccount,destination))throw Error('Service destinataire invalide.');
    const previewAfter=regularisation?quantity:stockActuel+(type==='entree'?quantity:-quantity);
    if(type==='sortie'&&previewAfter<0)throw Error('Quantité supérieure au stock affiché. Rechargez le produit.');
    const manualOrder=permissions.canPurchase(currentAccount)&&form.get('a_commander')==='Oui'&&previewAfter>stockMin;
    if(manualOrder&&!await window.StockerAuth.verifyOnlineSession(currentAccount))throw Error('Demande manuelle réservée à Admin connecté en ligne.');
    const id=stockEngine.newId();
    const record={_id:id,photos:[]};
    form.forEach((value,key)=>{if(!key.startsWith('_'))record[key]=key==='date_sortie'?new Date(value).toISOString():value;});
    Object.assign(record,{_id:id,axe1:destination,axe2:'SUP=SEMPQRLER',compte_operateur:currentAccount,code_produit:codeProduit,type_mouvement:type,stock_min:stockMin,stock_max:stockMax});
    if(type!=='entree')for(const key of ['fournisseur','numero_commande','numero_bl'])delete record[key];
    for(const file of imageFiles) {
      const encoded=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(Error('Photo illisible.'));reader.readAsDataURL(file);});
      record.photos.push(encoded);
    }
    if (normalizeProductCode(document.getElementById('code_produit').value)!==normalizedCode ||
        window.StockerAuth.getCurrentSession().accountId!==currentAccount) throw Error('Produit ou compte modifié pendant la saisie.');
    await stockQueue.queue.enqueue({id,record,quantity,expected,initial:{before:stockActuel,min:expected.min,max:expected.max},changeThresholds,manualOrder});
    queued=true;
    resetForm();
    updateSubmitStatus('is-warning','Saisie conservée sur cet appareil. Validation du stock en attente : ne pas ressaisir.');
    const results=await stockQueue.flush();
    if(!results.some(result=>result.record._id===id)) {
      const item=(await stockQueue.queue.list()).find(doc=>doc._id===id);
      if(item)updateSubmitStatus('is-warning',item.status==='blocked'?'Saisie à contrôler : '+item.error:'Saisie en attente de validation distante. Ne pas ressaisir.');
    }
  } catch(error) {
    console.error('Erreur mouvement',error);
    updateSubmitStatus(queued?'is-warning':'is-error',queued?'Saisie déjà conservée, confirmation en attente : ne pas ressaisir.':error.message||'Saisie non enregistrée.');
    if(!queued)alert(error.message||'Saisie non enregistrée.');
  } finally {
    isSubmitting=false;
    restoreSelectedScanMode();
  }
});

// Réinitialisation
function resetForm() {
  document.getElementById("stockForm").reset();
  imageFiles = [];
  document.getElementById("previewContainer").innerHTML = "";
  updatePhotoCount();
  document.getElementById("code_produit").value = "";
  ++stockLoadSequence;
  loadedStockCode = "";
  loadedThresholds = null;
  loadedSnapshot = null;
  existingStock = false;
  refreshStockLock();
  document.getElementById("designation").value = "";
  document.getElementById("axe1").value = currentAccount;
  document.getElementById("axe2").value = "SUP=SEMPQRLER";
  setStockFields({ stockActuel: 0, stockMin: 0, stockMax: 0 });
  updateSortieDate();
}

document.getElementById("resetBtn").addEventListener("click", () => {
  if (confirm("Voulez-vous vraiment réinitialiser le formulaire ?")) {
    hideSubmitStatus();
    resetForm();
  }
});



