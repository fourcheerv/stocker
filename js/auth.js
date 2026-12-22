const StockerAuth = (() => {
  const COUCHDB_BASE_URL = "https://couchdb.monproprecloud.fr";
  const isTest = !(location.hostname === "fourcheerv.github.io" && location.pathname.startsWith("/stocker/") && !location.pathname.startsWith("/stocker/test/"));
  const sessionStore = {
    getItem: key => sessionStorage.getItem((isTest ? "stocker-test:" : "") + key),
    setItem: (key, value) => sessionStorage.setItem((isTest ? "stocker-test:" : "") + key, value),
    removeItem: key => sessionStorage.removeItem((isTest ? "stocker-test:" : "") + key)
  };
  if (isTest) document.addEventListener("DOMContentLoaded", () => {
    const banner = document.createElement("div");
    banner.textContent = "TEST — données locales uniquement — mot de passe de démonstration : test";
    banner.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:10000;background:#a65a00;color:white;padding:8px;text-align:center;font-weight:bold;font-size:13px";
    document.body.prepend(banner);
  });
  const AUTH_CACHE_KEY = "stocker-auth-cache-v1";
  const SESSION_KEYS = [
    "currentAccount",
    "currentServiceName",
    "authenticated",
    "authMode",
    "lastAuthAt"
  ];

  // Ne jamais conserver les mots de passe dans le navigateur.
  // Le cache historique est supprimé uniquement dans la version de production.
  if (!isTest) {
    try { localStorage.removeItem(AUTH_CACHE_KEY); } catch (error) {
      console.warn("Impossible de supprimer l’ancien cache d’authentification :", error);
    }
  }
  const OFFLINE_SESSION_MAX_AGE = 8 * 60 * 60 * 1000;

  function hasValidOfflineSession(session = getCurrentSession()) {
    const age = Date.now() - Date.parse(sessionStore.getItem("lastAuthAt") || "");
    return session.isAuthenticated && !!session.accountId && Number.isFinite(age) &&
      age >= 0 && age <= OFFLINE_SESSION_MAX_AGE;
  }

  function persistClientSession(accountId, serviceName, authMode = "online") {
    sessionStore.setItem("currentAccount", accountId);
    sessionStore.setItem("currentServiceName", serviceName);
    sessionStore.setItem("authenticated", "true");
    sessionStore.setItem("authMode", authMode);
    sessionStore.setItem("lastAuthAt", new Date().toISOString());
  }

  function clearClientSession() {
    SESSION_KEYS.forEach((key) => sessionStore.removeItem(key));
    sessionStore.removeItem("postLoginMessage");
  }

  function getCurrentSession() {
    return {
      accountId: sessionStore.getItem("currentAccount"),
      serviceName: sessionStore.getItem("currentServiceName"),
      isAuthenticated: sessionStore.getItem("authenticated") === "true",
      authMode: sessionStore.getItem("authMode") || "online"
    };
  }

  function isOfflineSession() {
    return getCurrentSession().authMode === "offline";
  }

  async function parseJsonSafely(response) {
    const text = await response.text();
    if (!text) return null;

    try {
      return JSON.parse(text);
    } catch (error) {
      console.warn("Réponse JSON CouchDB invalide :", error);
      return null;
    }
  }

  async function loginRemote(accountId, password) {
    try {
      const response = await fetch(`${COUCHDB_BASE_URL}/_session`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        credentials: "include",
        body: `name=${encodeURIComponent(accountId)}&password=${encodeURIComponent(password)}`
      });
      const payload = await parseJsonSafely(response);

      if (response.ok && payload && payload.ok) {
        return { success: true };
      }

      if (response.status === 401 || response.status === 403) {
        return {
          success: false,
          reason: "invalid_credentials",
          error: (payload && payload.reason) || "Identifiant ou mot de passe incorrect"
        };
      }

      return {
        success: false,
        reason: "unavailable",
        error: (payload && payload.reason) || "Connexion au serveur impossible"
      };
    } catch (error) {
      console.error("Erreur connexion CouchDB :", error);
      return {
        success: false,
        reason: "unavailable",
        error: "Connexion au serveur impossible"
      };
    }
  }

  async function validateRemoteSession(accountId) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`${COUCHDB_BASE_URL}/_session`, {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        signal: controller.signal
      });
      if (response.status >= 500 || response.status === 429) return { success: false, reason: "unreachable" };
      const session = await parseJsonSafely(response);

      if (response.ok && session && session.userCtx && session.userCtx.name === accountId) {
        return { success: true };
      }

      return { success: false, reason: "invalid_session" };
    } catch (error) {
      console.error("Erreur vérification session :", error);
      return { success: false, reason: "unreachable" };
    } finally {
      clearTimeout(timeout);
    }
  }

  // Seul le cookie CouchDB existant peut rétablir une session. Aucun mot de passe mémorisé.
  async function tryRestoreRemoteSession(accountId = null) {
    if (isTest) return false;
    const session = getCurrentSession();
    const targetAccountId = accountId || session.accountId;
    if (!session.isAuthenticated || !targetAccountId || targetAccountId !== session.accountId) return false;
    const validation = await validateRemoteSession(targetAccountId);
    if (!validation.success) return false;
    persistClientSession(targetAccountId, session.serviceName || targetAccountId, "online");
    return true;
  }

  async function verifyOnlineSession(accountId) {
    const session = getCurrentSession();
    if (!session.isAuthenticated || !accountId || session.accountId !== accountId) return false;
    if (isTest) return session.authMode === "test";
    return tryRestoreRemoteSession(accountId);
  }

  async function login(account, password) {
    if (isTest) {
      if (password !== "test") return {success:false,error:"Utilisez le mot de passe de démonstration : test"};
      persistClientSession(account.id, account.name, "test");
      return {success:true,mode:"test"};
    }
    const remoteLogin = await loginRemote(account.id, password);

    if (remoteLogin.success) {
      persistClientSession(account.id, account.name, "online");
      return { success: true, mode: "online" };
    }

    if (remoteLogin.reason === "invalid_credentials") {
      clearClientSession();
      return { success: false, error: remoteLogin.error };
    }

    clearClientSession();
    return {
      success: false,
      error: "CouchDB est indisponible. Connectez-vous en ligne pour ouvrir une nouvelle session. Une session déjà ouverte peut fonctionner temporairement hors ligne."
    };
  }

  async function ensureAuthenticatedSession(options = {}) {
    const { redirectTo = "login.html" } = options;
    const session = getCurrentSession();

    if (!session.accountId || !session.isAuthenticated) {
      clearClientSession();
      window.location.href = redirectTo;
      return false;
    }

    if (isTest) {
      if (session.authMode === 'test') return true;
      clearClientSession(); window.location.href = redirectTo; return false;
    }
    const validation = await validateRemoteSession(session.accountId);
    if (validation.success) {
      persistClientSession(session.accountId, session.serviceName || session.accountId, "online");
      return true;
    }

    if (validation.reason === "unreachable" && hasValidOfflineSession(session)) {
      // Ne pas prolonger la durée de validité en restant hors ligne.
      sessionStore.setItem("authMode", "offline");
      return true;
    }

    clearClientSession();
    window.location.href = redirectTo;
    return false;
  }

  async function logout(options = {}) {
    const { redirectTo = "login.html" } = options;
    if (isTest) { clearClientSession(); window.location.href = redirectTo; return; }

    try {
      await fetch(`${COUCHDB_BASE_URL}/_session`, {
        method: "DELETE",
        credentials: "include"
      });
    } catch (error) {
      console.error("Erreur de déconnexion CouchDB :", error);
    } finally {
      clearClientSession();
      window.location.href = redirectTo;
    }
  }

  return {
    COUCHDB_BASE_URL,
    isTest,
    sessionStore,
    localDbName: isTest ? 'stocks_test' : 'stocks',
    clearClientSession,
    ensureAuthenticatedSession,
    hasValidOfflineSession,
    verifyOnlineSession,
    getCurrentSession,
    isOfflineSession,
    login,
    logout,
    tryRestoreRemoteSession
  };
})();

window.StockerAuth = StockerAuth;

