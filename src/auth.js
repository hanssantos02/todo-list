export const AUTH_STORAGE_KEY = "ledger-auth";
export const SIGN_IN_SENT_MESSAGE =
  "Check your email on this device and open the link.";
export const LINK_EXPIRED_MESSAGE =
  "That sign-in link expired or was opened in another browser. Send a new one.";
export const RATE_LIMIT_MESSAGE = "Too many emails. Try again in an hour.";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const AUTH_ERROR_PARAM_RE = /(?:^|[?&#])(?:error|error_code|error_description)=/;
const AUTH_MESSAGES = {
  sent: SIGN_IN_SENT_MESSAGE,
  expired: LINK_EXPIRED_MESSAGE,
  rateLimit: RATE_LIMIT_MESSAGE,
};

const defaultLoadSupabase = () =>
  import(/* webpackChunkName: "supabase" */ "@supabase/supabase-js");
const defaultLoadBridge = () =>
  import(/* webpackChunkName: "sync-supabase" */ "./sync-supabase.js");

function parseLocationUrl(location) {
  try {
    if (location?.href) return new URL(location.href);
    if (location?.origin && location.origin !== "null") {
      return new URL(
        `${location.origin}${location.pathname || "/"}${location.search || ""}${location.hash || ""}`,
      );
    }
  } catch {}
  return null;
}

export function buildEmailRedirectTo(location) {
  const parsed = parseLocationUrl(location);
  if (parsed) {
    return `${parsed.origin}${parsed.pathname}`;
  }
  return `${location?.origin || ""}${location?.pathname || "/"}`;
}

export function createAuthController({
  config = null,
  storage = typeof window !== "undefined" ? window.localStorage : null,
  location = typeof window !== "undefined" ? window.location : null,
  history = typeof window !== "undefined" ? window.history : null,
  loadSupabase = defaultLoadSupabase,
  engine = null,
  createRemote = null,
} = {}) {
  const configured = Boolean(config?.url?.trim?.() && config?.anonKey?.trim?.());
  const listeners = new Set();

  let boundEngine = engine;
  let bridge = null;
  let bridgePromise = null;
  let initPromise = null;
  let currentUser = null;
  let authError = null;
  let destroyed = false;

  function getUser() {
    return currentUser ? { ...currentUser } : null;
  }

  function notify() {
    if (destroyed) return;
    const snapshot = { user: getUser(), error: authError };
    for (const listener of [...listeners]) {
      try {
        listener(snapshot);
      } catch {}
    }
  }

  function resetLocalSession() {
    currentUser = null;
    authError = null;
    try {
      storage?.removeItem?.(AUTH_STORAGE_KEY);
    } catch {}
    notify();
  }

  function setLinkExpiredError() {
    if (destroyed) return;
    authError = LINK_EXPIRED_MESSAGE;
    notify();
  }

  function ensureBridge() {
    if (!configured) return Promise.resolve(null);
    if (bridge) return Promise.resolve(bridge);
    if (!bridgePromise) {
      bridgePromise = Promise.all([loadSupabase(), defaultLoadBridge()])
        .then(([supabaseModule, bridgeModule]) => {
          if (destroyed) return null;
          bridge = bridgeModule.createSupabaseAuthBridge({
            sbMod: supabaseModule,
            config,
            storageKey: AUTH_STORAGE_KEY,
            storage,
            location,
            history,
            createRemote,
            buildRedirectTo: buildEmailRedirectTo,
            messages: AUTH_MESSAGES,
            getEngine: () => boundEngine,
            isDestroyed: () => destroyed,
            onState({ user, error, forceNotify }) {
              let changed = Boolean(forceNotify);
              if (user !== undefined) {
                const nextUser = user ? { id: user.id, email: user.email } : null;
                if (
                  nextUser?.id !== currentUser?.id ||
                  nextUser?.email !== currentUser?.email
                ) {
                  changed = true;
                }
                currentUser = nextUser;
              }
              if (error !== undefined && error !== authError) {
                authError = error;
                changed = true;
              }
              if (changed) notify();
            },
          });
          return bridge;
        })
        .catch((err) => {
          bridgePromise = null;
          throw err;
        });
    }
    return bridgePromise;
  }

  function init() {
    if (!initPromise) {
      initPromise = (async () => {
        if (!configured || destroyed) return;
        const parsedUrl = parseLocationUrl(location);
        const hasCode = Boolean(parsedUrl?.searchParams.has("code"));
        const hasError = Boolean(
          parsedUrl && AUTH_ERROR_PARAM_RE.test(`${parsedUrl.search}${parsedUrl.hash}`),
        );
        let hasStoredSession = false;
        try {
          hasStoredSession = Boolean(storage?.getItem?.(AUTH_STORAGE_KEY)?.trim?.());
        } catch {}

        if (!hasCode && !hasStoredSession) {
          if (hasError) {
            const bridgeModule = await defaultLoadBridge();
            if (destroyed) return;
            bridgeModule.cleanAuthUrlParams(location, history);
            setLinkExpiredError();
          }
          return;
        }

        try {
          const activeBridge = await ensureBridge();
          if (activeBridge && !destroyed) {
            await activeBridge.completeInit({ hasCode, hasError });
          }
        } catch {
          if (hasCode || hasError) {
            setLinkExpiredError();
          }
        }
      })();
    }
    return initPromise;
  }

  if (engine) init();

  return {
    get hasConfig() {
      return configured;
    },
    init,
    attachEngine(nextEngine) {
      boundEngine = nextEngine;
      bridge?.syncAttachedEngine();
      return init();
    },
    async signIn(rawEmail) {
      if (!configured) {
        return { ok: false, error: "Sync isn't set up in this build." };
      }
      const email = typeof rawEmail === "string" ? rawEmail.trim() : "";
      if (!EMAIL_RE.test(email)) {
        return { ok: false, error: "Enter a valid email address." };
      }
      try {
        const activeBridge = await ensureBridge();
        if (!activeBridge || destroyed) {
          return { ok: false, error: "Sign-in is unavailable right now." };
        }
        return activeBridge.signIn(email);
      } catch {
        return { ok: false, error: "Couldn't send sign-in link. Try again." };
      }
    },
    async signOut() {
      if (bridge) return bridge.signOut();
      boundEngine?.stop();
      resetLocalSession();
      return { ok: true };
    },
    async signOutAndRemoveData() {
      if (bridge) return bridge.signOutAndRemoveData();
      const result = await boundEngine?.signOutAndClearLocalData?.();
      if (result?.deferred) {
        return {
          cleared: false,
          deferred: true,
          error: "Close the open editor first.",
        };
      }
      resetLocalSession();
      return { cleared: true, deferred: false };
    },
    getUser,
    getError() {
      return authError;
    },
    clearError() {
      if (authError !== null) {
        authError = null;
        notify();
      }
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy() {
      destroyed = true;
      bridge?.destroy();
      listeners.clear();
    },
  };
}
