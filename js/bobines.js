let qrReader = null;
let isSubmitting = false;
let imageFiles = [];
let currentAccount = null;
const permissions = window.StockerPermissions;
let produitsScannes = [];
let dernierScanTime = 0;
let dernierScanCode = "";
const COUCHDB_BASE_URL = window.StockerAuth.COUCHDB_BASE_URL;
const COUCHDB_DB_URL = `${COUCHDB_BASE_URL}/stocks`;

/* =======================
   DATABASE
======================= */

const localDB = new PouchDB(window.StockerAuth.localDbName);
let remoteDB = null;
let syncHandler = null;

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

  syncHandler = localDB.sync(setupRemoteDB(), { live: true, retry: true, push:{filter:window.StockerStock.pushFilter} })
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

async function logout() {
  await window.StockerAuth.logout({ redirectTo: "login.html" });
}

/* =======================
   UTILITAIRES
======================= */

function playBeep() {
  const beep = document.getElementById("beep-sound");
  if (beep) {
    beep.currentTime = 0;
    beep.play().catch(() => {});
  }
}

function focusScannerInput() {
  const input = document.getElementById("code_produit");
  if (input) {
    input.focus();
    input.select();
  }
}

/* =======================
   PHOTOS
======================= */

function compresserImage(file, callback) {
  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      const maxWidth = 800;
      canvas.width = maxWidth;
      canvas.height = (img.height / img.width) * maxWidth;
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(callback, "image/jpeg", 0.6);
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

function updatePhotoCount() {
  document.getElementById("photoCount").textContent = imageFiles.length;
  const takePhotoBtn = document.getElementById("takePhotoBtn");
  const chooseGalleryBtn = document.getElementById("chooseGalleryBtn");
  const isDisabled = imageFiles.length >= 3;
  if (takePhotoBtn) takePhotoBtn.disabled = isDisabled;
  if (chooseGalleryBtn) chooseGalleryBtn.disabled = isDisabled;
  if (takePhotoBtn) takePhotoBtn.style.opacity = isDisabled ? "0.5" : "1";
  if (chooseGalleryBtn) chooseGalleryBtn.style.opacity = isDisabled ? "0.5" : "1";
}

function handleFiles(list) {
  const files = Array.from(list);
  
  // Limite de taille (5MB)
  for (const file of files) {
    if (file.size > 5 * 1024 * 1024) {
      alert(`Photo trop volumineuse : ${(file.size / 1024 / 1024).toFixed(1)}MB (max 5MB)`);
      return;
    }
  }
  
  if (imageFiles.length >= 3) {
    alert("Maximum 3 photos atteint !");
    return;
  }
  if (imageFiles.length + files.length > 3) {
    alert(`Maximum 3 photos ! Vous pouvez ajouter ${3 - imageFiles.length} photo(s) seulement.`);
    return;
  }
  files.forEach((file) => {
    if (!file.type.startsWith("image/")) return;
    compresserImage(file, (blob) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        imageFiles.push({ dataUrl: e.target.result, existing: false });
        
        const wrap = document.createElement("div");
        wrap.className = "preview-image";
        const img = document.createElement("img");
        img.src = e.target.result;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "remove-button";
        btn.textContent = "×";
        btn.onclick = (ev) => {
          ev.preventDefault();
          const idx = [...wrap.parentNode.children].indexOf(wrap);
          imageFiles.splice(idx, 1);
          wrap.remove();
          updatePhotoCount();
        };
        wrap.append(img, btn);
        document.getElementById("previewContainer").append(wrap);
        updatePhotoCount();
      };
      reader.readAsDataURL(blob);
    });
  });
}

/* =======================
   SCAN
======================= */

async function enregistreScan(code) {
  if (!permissions.isBobines(currentAccount) || !(await ensureAuthenticatedSession()) || window.StockerAuth.getCurrentSession().accountId !== currentAccount) return;
  // Anti-doublon caméra
  const now = Date.now();
  if (code === dernierScanCode && now - dernierScanTime < 2000) {
    console.log("Scan ignoré (trop rapide)");
    return;
  }
  dernierScanCode = code;
  dernierScanTime = now;
  
  // Contrôle 16 digits
  if (!/^\d{16}$/.test(code)) {
    showScanInfo("❌ Code barre invalide - Doit contenir exactement 16 chiffres", "warning");
    playBeep();
    document.getElementById("code_produit").value = "";
    focusScannerInput();
    return;
  }
  
  const input = document.getElementById("code_produit");
  input.value = code;
  input.classList.add("grandScan");
  setTimeout(() => input.classList.remove("grandScan"), 800);

  localDB.allDocs({ include_docs: true }).then((docs) => {
    const existant = docs.rows.find(
      (row) =>
        row.doc &&
        row.doc.code_produit === code &&
        row.doc.axe1 === currentAccount
    );
   
    if (existant) {
      showScanInfo("⚠️ Code barre déjà scanné", "warning");
      // Charger les données existantes
      loadFromHistory(code);
    } else {
      const quantite = 1;
      
      // === Éviter les doublons dans l'historique ===
      const existingIndex = produitsScannes.findIndex(item => item.code === code);
      if (existingIndex !== -1) {
        produitsScannes[existingIndex].quantite += 1;
      } else {
        produitsScannes.push({ code, quantite, ts: new Date().toISOString() });
      }
         
      majAffichageListeScans();

      const record = {
        _id: new Date().toISOString(),
        type: "bobine",
        code_produit: code,
        quantité_consommee: quantite,
        remarques: "",
        axe1: currentAccount,
        photos: [],
      };

   localDB.put(record).then(() => {
  showScanInfo("✅ Code barre enregistré - Ajouter photos si besoin", "success");
  // ✅ Ajouter à l'historique des scans
  const existingIndex = produitsScannes.findIndex(item => item.code === code);
  if (existingIndex === -1) {
    produitsScannes.push({ code, quantite: 1, ts: new Date().toISOString() });
    majAffichageListeScans();
  }
  input.value = "";
  focusScannerInput();
}).catch(() => {
  showScanInfo("❌ Erreur lors de l'enregistrement", "warning");
  playBeep();
});
   
    }
  }).catch((err) => {
    console.error("Erreur DB:", err);
    showScanInfo("❌ Erreur de connexion", "warning");
    playBeep();
  });
}

function loadFromHistory(code) {
  // Contrôle 16 digits pour le chargement
  if (!/^\d{16}$/.test(code)) {
    showScanInfo("⚠️ Code non conforme (pas 16 chiffres) - Chargement impossible", "warning");
    playBeep();
    return;
  }
  
  const input = document.getElementById("code_produit");
  input.value = code;
  input.focus();
  
  localDB.allDocs({ include_docs: true }).then((docs) => {
    const existing = docs.rows.find(
      (row) =>
        row.doc &&
        row.doc.code_produit === code &&
        row.doc.axe1 === currentAccount
    );
    if (existing && existing.doc) {
      document.getElementById("remarques").value = existing.doc.remarques || "";
      
      // Fusion des photos
      const existingUrls = new Set(imageFiles.map(f => f.dataUrl));
      
      if (existing.doc.photos && existing.doc.photos.length > 0) {
        existing.doc.photos.forEach((photoBase64) => {
          if (!existingUrls.has(photoBase64)) {
            imageFiles.push({ dataUrl: photoBase64, existing: true });
            
            const wrapper = document.createElement("div");
            wrapper.className = "preview-image";
            const img = document.createElement("img");
            if (typeof photoBase64 !== "string" || !/^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(photoBase64)) return;
            img.src = photoBase64;
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "remove-button";
            btn.textContent = "×";
            btn.onclick = (ev) => {
              ev.preventDefault();
              const idx = [...wrapper.parentNode.children].indexOf(wrapper);
              imageFiles.splice(idx, 1);
              wrapper.remove();
              updatePhotoCount();
            };
            wrapper.append(img, btn);
            document.getElementById("previewContainer").append(wrapper);
          }
        });
        updatePhotoCount();
      }
      
      showScanInfo(`Code ${code} chargé - Ajouter photos et cliquer "Enregistrer"`, "success");
    } else {
      showScanInfo(`Code ${code} mis en place - Ajouter photos et enregistrer`, "success");
    }
  });
}

function majAffichageListeScans() {
  const ul = document.getElementById("scanListUl");
  if (!ul) return;
  ul.innerHTML = "";
  
  localDB.allDocs({ include_docs: true }).then((docs) => {
    // Filtrer les codes à 16 chiffres
    const codesValides = produitsScannes.filter(item => /^\d{16}$/.test(item.code));
    
    codesValides
      .slice(-10)
      .reverse()
      .forEach((item) => {
        const li = document.createElement("li");
        const link = document.createElement("a");
        link.href = "#";
        
        const existingDoc = docs.rows.find(
          (row) =>
            row.doc &&
            row.doc.code_produit === item.code &&
            row.doc.axe1 === currentAccount &&
            row.doc.photos &&
            row.doc.photos.length > 0
        );
        
        const photoIndicator = existingDoc ? "📸 " : "";
        link.textContent = `${photoIndicator}Produit ${item.code} — Quantité : ${item.quantite}`;
        link.style.cursor = "pointer";
        link.style.color = "#0c81b4";
        link.style.textDecoration = "underline";
        
        link.onclick = (e) => {
          e.preventDefault();
          loadFromHistory(item.code);
        };
        
        li.appendChild(link);
        ul.appendChild(li);
      });
  });
}

function showScanInfo(msg, type = "success") {
  const el = document.getElementById("scan-info");
  if (!el) return;
  el.textContent = msg;
  el.style.color = type === "success" ? "#27ae60" : "#e67e22";
  el.style.display = "block";
  
  // ✅ Animation d'entrée
  el.style.animation = "none";
  el.offsetHeight; // Force reflow
  el.style.animation = "fadeIn 0.3s ease";
  
  // ✅ Reste visible 5 secondes au lieu de 2.6
  clearTimeout(el._timeout);
  el._timeout = setTimeout(() => {
    el.style.animation = "fadeOut 0.3s ease";
    setTimeout(() => (el.style.display = "none"), 300);
  }, 5000);
}

/* =======================
   CAMÉRA
======================= */

function initQRScanner() {
  if (!window.Html5Qrcode) return;
  document.getElementById("qr-reader").style.display = "block";

  Html5Qrcode.getCameras().then(() => {
    qrReader = new Html5Qrcode("qr-reader");
    qrReader.start(
      { facingMode: "environment" },
      { fps: 10, qrbox: { width: 250, height: 250 } },
      (text) => {
        if (/^\d{16}$/.test(text)) {
          enregistreScan(text);
        } else {
          showScanInfo("❌ Code barre invalide - Doit contenir exactement 16 chiffres", "warning");
          playBeep();
        }
      }
    );
  });
}

function stopQRScanner() {
  document.getElementById("qr-reader").style.display = "none";
  if (qrReader) qrReader.stop().catch(() => {});
}

/* =======================
   RESET
======================= */

function resetForm(keepCode = true) {
  if (!keepCode) {
    document.getElementById("code_produit").value = "";
  }
  document.getElementById("remarques").value = "";
  imageFiles = [];
  document.getElementById("previewContainer").innerHTML = "";
  updatePhotoCount();
  focusScannerInput();
}

function initializeVoiceInputSupport() {
  if (!window.VoiceInputEnhancer) return;

  window.VoiceInputEnhancer.attach("#remarques", {
    lang: "fr-FR",
    ariaLabel: "Dicter les remarques"
  });
}

/* =======================
   INIT
======================= */

window.addEventListener("DOMContentLoaded", async () => {
  currentAccount = window.StockerAuth.sessionStore.getItem("currentAccount");
  if (!(await ensureAuthenticatedSession())) return;

  currentAccount = window.StockerAuth.sessionStore.getItem("currentAccount");
  if (!permissions.isBobines(currentAccount)) {
    window.location.href = permissions.isAdmin(currentAccount) ? 'admin.html' : 'index.html';
    return;
  }

  window.addEventListener("online", async () => {
    await window.StockerAuth.tryRestoreRemoteSession(currentAccount);
  });

  if (!window.StockerAuth.isTest) { setupRemoteDB(); startSync(); }

  document.getElementById("axe1").value = currentAccount;
  document.getElementById("currentUserLabel").textContent =
    window.StockerAuth.sessionStore.getItem("currentServiceName") || currentAccount;
  initializeVoiceInputSupport();

  const adminLink = document.getElementById("adminLink");
  adminLink.style.display = "block";
  adminLink.href = `admin.html?fromIndex=true&account=${encodeURIComponent(
    currentAccount
  )}`;

  document.getElementById("logoutBtn").onclick = logout;

  const mode = document.getElementById("modeScan");
  const qrDiv = document.getElementById("qr-reader");

  mode.value = "bluetooth";
  qrDiv.style.display = "none";
  focusScannerInput();

  mode.onchange = () => {
    if (mode.value === "camera") {
      initQRScanner();
    } else {
      stopQRScanner();
      focusScannerInput();
    }
  };

  document.getElementById("takePhotoBtn").onclick = () =>
    document.getElementById("cameraInput").click();
  document.getElementById("chooseGalleryBtn").onclick = () =>
    document.getElementById("galleryInput").click();
  document.getElementById("cameraInput").onchange = (e) =>
    handleFiles(e.target.files);
  document.getElementById("galleryInput").onchange = (e) =>
    handleFiles(e.target.files);

  const resetBtn = document.getElementById("resetBtn");
  if (resetBtn) {
    resetBtn.onclick = () => {
      document.getElementById("bobinesForm").reset();
      resetForm(false);
    };
  }

  const codeField = document.getElementById("code_produit");
  
  codeField.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const code = codeField.value.trim();
      
      if (!/^\d{16}$/.test(code)) {
        showScanInfo("❌ Code barre invalide - Doit contenir exactement 16 chiffres", "warning");
        playBeep();
        codeField.value = "";
        e.preventDefault();
        return;
      }
      
      enregistreScan(code);
      e.preventDefault();
    }
  });

  // ==========================================
  // ✅ VALIDATION VISUELLE EN TEMPS RÉEL
  // ==========================================
  const codeInput = document.getElementById("code_produit");
  codeInput.addEventListener("input", function() {
    const code = this.value.trim();
    this.classList.remove("code-input-success", "code-input-error");
    
    if (code.length === 16) {
      if (/^\d{16}$/.test(code)) {
        this.classList.add("code-input-success");
      } else {
        this.classList.add("code-input-error");
      }
    }
  });

  // ==========================================
  // ✅ FORMULAIRE D'ENREGISTREMENT AMÉLIORÉ
  // ==========================================
  document.getElementById("bobinesForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!permissions.isBobines(currentAccount) || !(await ensureAuthenticatedSession()) || window.StockerAuth.getCurrentSession().accountId !== currentAccount) return;
    const code = document.getElementById("code_produit").value.trim();

    if (!/^\d{16}$/.test(code)) {
      showScanInfo("❌ Code barre invalide - Doit contenir exactement 16 chiffres", "warning");
      playBeep();
      return;
    }
    
    const quantité_consommee = 1;
    const remarques = document.getElementById("remarques").value.trim();
    const axe1 = currentAccount;

    // Récupération des photos
    const photos = [];
    for (const f of imageFiles) {
      if (f.dataUrl) {
        photos.push(f.dataUrl);
      } else {
        const base64 = await new Promise((ok) => {
          const r = new FileReader();
          r.onload = () => ok(r.result);
          r.readAsDataURL(f);
        });
        photos.push(base64);
      }
    }

    try {
      // Vérifier si le code existe déjà
      const docs = await localDB.allDocs({ include_docs: true });
      const toUpdate = docs.rows.find(
        (row) =>
          row.doc &&
          row.doc.code_produit === code &&
          row.doc.axe1 === currentAccount
      );
      
      if (toUpdate) {
        // MISE À JOUR - Code existe déjà
        toUpdate.doc.remarques = remarques || toUpdate.doc.remarques;
        toUpdate.doc.quantité_consommee = quantité_consommee;
        
        if (photos.length) {
          if (!toUpdate.doc.photos) toUpdate.doc.photos = [];
          // Fusionner les photos sans doublons
          const existingPhotos = new Set(toUpdate.doc.photos);
          for (const photo of photos) {
            if (!existingPhotos.has(photo)) {
              toUpdate.doc.photos.push(photo);
              existingPhotos.add(photo);
            }
          }
          // Limiter à 3 photos
          if (toUpdate.doc.photos.length > 3) {
            toUpdate.doc.photos = toUpdate.doc.photos.slice(0, 3);
            showScanInfo("Maximum 3 photos ! Les photos supplémentaires ont été ignorées", "warning");
          }
        }
        
        await localDB.put(toUpdate.doc);
        showScanInfo("✅ Enregistrement mis à jour avec succès !", "success");
        
        // Réinitialiser le formulaire
        resetForm(false);
        
      } else {
        // NOUVEL ENREGISTREMENT
        const record = {
          _id: new Date().toISOString(),
          type: "bobine",
          code_produit: code,
          quantité_consommee,
          remarques,
          axe1,
          photos: photos.slice(0, 3), // Limiter à 3 photos
        };

        await localDB.put(record);
        showScanInfo("✅ Nouveau code-barres enregistré avec succès !", "success");
        
       // ✅ AJOUTER À L'HISTORIQUE DES SCANS (MANUEL)
      const existingIndex = produitsScannes.findIndex(item => item.code === code);
      if (existingIndex === -1) {
        produitsScannes.push({ code, quantite: 1, ts: new Date().toISOString() });
        majAffichageListeScans();
      } else {
     // Si le code existe déjà, incrémenter la quantité
     produitsScannes[existingIndex].quantite += 1;
     majAffichageListeScans();
      }
        // Réinitialiser le formulaire
        resetForm(false);
      }
      
    } catch (err) {
      console.error("Erreur lors de l'enregistrement:", err);
      showScanInfo("❌ Erreur lors de l'enregistrement", "warning");
      playBeep();
    }
  };

}); // FIN de DOMContentLoaded

