import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  AUTH_STORAGE_KEY,
  LINK_EXPIRED_MESSAGE,
  RATE_LIMIT_MESSAGE,
  SIGN_IN_SENT_MESSAGE,
  buildEmailRedirectTo,
  createAuthController,
} from "../src/auth.js";

const CONFIG = {
  url: "https://example.supabase.test",
  anonKey: "sb_publishable_synthetic_auth_test",
};

function createFakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    has: (k) => map.has(k),
  };
}

function createFakeHistoryLocation(initialHref = "https://user.github.io/todo-list/") {
  const location = { href: initialHref };
  const replaced = [];
  const history = {
    state: null,
    replaceState(state, _title, url) {
      history.state = state;
      location.href = new URL(url, location.href).toString();
      replaced.push(location.href);
    },
  };
  return { location, history, replaced };
}

function createFakeEngine() {
  const calls = [];
  let clearResult = { cleared: true, deferred: false };
  return {
    calls,
    setClearResult(next) {
      clearResult = next;
    },
    async start({ userId, remote }) {
      calls.push({ method: "start", userId, remoteUserId: remote?.userId });
    },
    stop() {
      calls.push({ method: "stop" });
    },
    async signOutAndClearLocalData() {
      calls.push({ method: "signOutAndClearLocalData" });
      return clearResult;
    },
  };
}

function createFakeSupabaseLoader(overrides = {}) {
  const state = {
    loadCalls: 0,
    createClientCalls: [],
    otpCalls: [],
    signOutCalls: [],
    authListeners: [],
    unsubscribed: false,
  };

  const client = {
    auth: {
      initializePromise: overrides.initializePromise ?? Promise.resolve({ error: null }),
      async getSession() {
        if (overrides.getSession) return overrides.getSession();
        return { data: { session: null }, error: null };
      },
      async signInWithOtp(args) {
        state.otpCalls.push(structuredClone(args));
        if (overrides.signInWithOtp) return overrides.signInWithOtp(args);
        return { data: { user: null, session: null }, error: null };
      },
      async signOut(options) {
        state.signOutCalls.push(options);
        if (overrides.signOut) return overrides.signOut(options);
        return { error: null };
      },
      onAuthStateChange(cb) {
        state.authListeners.push(cb);
        return {
          data: {
            subscription: {
              unsubscribe() {
                state.unsubscribed = true;
              },
            },
          },
        };
      },
    },
    from: () => ({ upsert: () => ({ select: async () => ({ data: [], error: null }) }) }),
    rpc: async () => ({ data: [], error: null }),
    storage: { from: () => ({}) },
    channel: () => ({ on() { return this; }, subscribe() { return this; } }),
    removeChannel: async () => "ok",
  };

  const loadSupabase = async () => {
    state.loadCalls += 1;
    return {
      createClient(url, anonKey, options) {
        state.createClientCalls.push({ url, anonKey, options: structuredClone(options) });
        return client;
      },
    };
  };

  const emitAuth = (event, session) => {
    for (const cb of state.authListeners) cb(event, session);
  };

  return { loadSupabase, client, state, emitAuth };
}

describe("createAuthController", () => {
  test("does not call loadSupabase when there is no stored session, no auth code, and no sign-in action", async () => {
    const loader = createFakeSupabaseLoader();
    const storage = createFakeStorage();
    const { location, history } = createFakeHistoryLocation("https://user.github.io/todo-list/?view=today");
    const engine = createFakeEngine();

    const auth = createAuthController({
      config: CONFIG,
      storage,
      location,
      history,
      loadSupabase: loader.loadSupabase,
      engine,
    });
    await auth.init();

    assert.equal(loader.state.loadCalls, 0);
    assert.equal(auth.getUser(), null);
    assert.equal(auth.getError(), null);
    assert.equal(engine.calls.length, 0);
    auth.destroy();
  });

  test("signIn trims email, validates format, sends redirect URL with origin + pathname only, and maps rate limits", async () => {
    const loader = createFakeSupabaseLoader();
    const storage = createFakeStorage();
    const { location, history } = createFakeHistoryLocation(
      "https://user.github.io/todo-list/?foo=bar&code=old#section",
    );
    const auth = createAuthController({
      config: CONFIG,
      storage,
      location,
      history,
      loadSupabase: loader.loadSupabase,
    });

    assert.equal(buildEmailRedirectTo(location), "https://user.github.io/todo-list/");

    // Invalid email rejected BEFORE loading supabase-js
    const bad = await auth.signIn("  not-an-email  ");
    assert.equal(bad.ok, false);
    assert.equal(loader.state.loadCalls, 0);

    // Valid email loads supabase-js with exact PKCE options and sends clean emailRedirectTo
    const ok = await auth.signIn("  Streamer@Example.com  ");
    assert.equal(ok.ok, true);
    assert.equal(ok.message, SIGN_IN_SENT_MESSAGE);
    assert.equal(loader.state.loadCalls, 1);
    assert.deepEqual(loader.state.createClientCalls[0], {
      url: CONFIG.url,
      anonKey: CONFIG.anonKey,
      options: {
        auth: {
          flowType: "pkce",
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
          storageKey: AUTH_STORAGE_KEY,
        },
      },
    });
    assert.deepEqual(loader.state.otpCalls[0], {
      email: "Streamer@Example.com",
      options: {
        emailRedirectTo: "https://user.github.io/todo-list/",
      },
    });

    // Rate-limit error mapped to plain copy
    const rateLoader = createFakeSupabaseLoader({
      signInWithOtp: async () => ({
        data: { user: null, session: null },
        error: { status: 429, code: "over_email_send_rate_limit", message: "Email rate limit exceeded" },
      }),
    });
    const rateAuth = createAuthController({
      config: CONFIG,
      storage,
      location,
      history,
      loadSupabase: rateLoader.loadSupabase,
    });
    const rateRes = await rateAuth.signIn("streamer@example.com");
    assert.equal(rateRes.ok, false);
    assert.equal(rateRes.error, RATE_LIMIT_MESSAGE);

    auth.destroy();
    rateAuth.destroy();
  });

  test("?code= URL is cleaned via history.replaceState on both success and error (including cross-browser missing verifier)", async () => {
    // 1. Success path: code exchanges to session, ?code & sb_flow_id removed, unrelated query kept
    const session = { user: { id: "user-1", email: "hans@example.com" } };
    const okLoader = createFakeSupabaseLoader({
      getSession: async () => ({ data: { session }, error: null }),
    });
    const okNav = createFakeHistoryLocation(
      "https://user.github.io/todo-list/?code=pkce-123&sb_flow_id=flow1&keep=1#top",
    );
    const engine = createFakeEngine();
    const okAuth = createAuthController({
      config: CONFIG,
      storage: createFakeStorage(),
      location: okNav.location,
      history: okNav.history,
      loadSupabase: okLoader.loadSupabase,
      engine,
    });
    await okAuth.init();

    assert.equal(okLoader.state.loadCalls, 1);
    assert.deepEqual(okAuth.getUser(), { id: "user-1", email: "hans@example.com" });
    assert.equal(okAuth.getError(), null);
    assert.equal(okNav.location.href, "https://user.github.io/todo-list/?keep=1#top");
    assert.equal(engine.calls.length, 1);
    assert.deepEqual(engine.calls[0], {
      method: "start",
      userId: "user-1",
      remoteUserId: "user-1",
    });
    okAuth.destroy();

    // 2. Error path (expired link / initializePromise error): URL cleaned & error shown
    const errLoader = createFakeSupabaseLoader({
      initializePromise: Promise.resolve({ error: { message: "OTP expired" } }),
      getSession: async () => ({ data: { session: null }, error: null }),
    });
    const errNav = createFakeHistoryLocation(
      "https://user.github.io/todo-list/?code=expired&error=access_denied&error_description=Expired",
    );
    const errAuth = createAuthController({
      config: CONFIG,
      storage: createFakeStorage(),
      location: errNav.location,
      history: errNav.history,
      loadSupabase: errLoader.loadSupabase,
      engine: createFakeEngine(),
    });
    await errAuth.init();

    assert.equal(errAuth.getUser(), null);
    assert.equal(errAuth.getError(), LINK_EXPIRED_MESSAGE);
    assert.equal(errNav.location.href, "https://user.github.io/todo-list/");
    errAuth.destroy();

    // 3. Cross-browser PKCE case (no code verifier in localStorage -> supabase-js returns null session, no error)
    const crossLoader = createFakeSupabaseLoader({
      getSession: async () => ({ data: { session: null }, error: null }),
    });
    const crossNav = createFakeHistoryLocation("https://user.github.io/todo-list/?code=other-browser");
    const crossAuth = createAuthController({
      config: CONFIG,
      storage: createFakeStorage(),
      location: crossNav.location,
      history: crossNav.history,
      loadSupabase: crossLoader.loadSupabase,
      engine: createFakeEngine(),
    });
    await crossAuth.init();

    assert.equal(crossAuth.getUser(), null);
    assert.equal(crossAuth.getError(), LINK_EXPIRED_MESSAGE);
    assert.equal(crossNav.location.href, "https://user.github.io/todo-list/");
    crossAuth.destroy();
  });

  test("onAuthStateChange starts engine once per user, dedupes TOKEN_REFRESHED for active user, and stops on SIGNED_OUT", async () => {
    const storage = createFakeStorage({ [AUTH_STORAGE_KEY]: '{"access_token":"tok"}' });
    const sessionA = { user: { id: "user-a", email: "a@example.com" } };
    const sessionB = { user: { id: "user-b", email: "b@example.com" } };
    const loader = createFakeSupabaseLoader({
      getSession: async () => ({ data: { session: sessionA }, error: null }),
    });
    const { location, history } = createFakeHistoryLocation();
    const engine = createFakeEngine();
    const changes = [];

    const auth = createAuthController({
      config: CONFIG,
      storage,
      location,
      history,
      loadSupabase: loader.loadSupabase,
      engine,
    });
    const unsub = auth.onChange((snap) => changes.push(snap));
    await auth.init();

    // Initial session started engine once for user-a
    assert.equal(engine.calls.length, 1);
    assert.equal(engine.calls[0].userId, "user-a");

    // Duplicate SIGNED_IN for same user does NOT restart engine
    loader.emitAuth("SIGNED_IN", sessionA);
    assert.equal(engine.calls.length, 1);

    // TOKEN_REFRESHED does nothing
    loader.emitAuth("TOKEN_REFRESHED", sessionA);
    assert.equal(engine.calls.length, 1);

    // SIGNED_OUT stops engine and clears user
    loader.emitAuth("SIGNED_OUT", null);
    assert.equal(auth.getUser(), null);
    assert.equal(engine.calls.length, 2);
    assert.equal(engine.calls[1].method, "stop");

    // New user SIGNED_IN starts engine for user-b
    loader.emitAuth("SIGNED_IN", sessionB);
    assert.deepEqual(auth.getUser(), { id: "user-b", email: "b@example.com" });
    assert.equal(engine.calls.length, 3);
    assert.equal(engine.calls[2].userId, "user-b");

    assert.ok(changes.length >= 2);
    unsub();
    auth.destroy();
    assert.equal(loader.state.unsubscribed, true);
  });

  test("both sign-out paths: keep data calls stop then local signOut; remove data handles deferred editor and local signOut", async () => {
    const storage = createFakeStorage({ [AUTH_STORAGE_KEY]: '{"access_token":"tok"}' });
    const session = { user: { id: "user-a", email: "a@example.com" } };
    const loader = createFakeSupabaseLoader({
      getSession: async () => ({ data: { session }, error: null }),
    });
    const { location, history } = createFakeHistoryLocation();
    const engine = createFakeEngine();

    const auth = createAuthController({
      config: CONFIG,
      storage,
      location,
      history,
      loadSupabase: loader.loadSupabase,
      engine,
    });
    await auth.init();

    // 1. Sign out and remove data while editor is dirty -> deferred, does NOT call auth.signOut!
    engine.setClearResult({ cleared: false, deferred: true });
    const deferred = await auth.signOutAndRemoveData();
    assert.equal(deferred.deferred, true);
    assert.equal(deferred.cleared, false);
    assert.equal(deferred.error, "Close the open editor first.");
    assert.equal(loader.state.signOutCalls.length, 0);
    assert.deepEqual(auth.getUser(), { id: "user-a", email: "a@example.com" });

    // 2. Editor closed -> signOutAndRemoveData clears local data THEN calls auth.signOut({ scope: "local" })
    const order = [];
    const origSignOut = loader.client.auth.signOut;
    loader.client.auth.signOut = async (opts) => {
      order.push(`auth.signOut:${opts?.scope}`);
      return origSignOut(opts);
    };
    const origClear = engine.signOutAndClearLocalData;
    engine.signOutAndClearLocalData = async () => {
      order.push("engine.signOutAndClearLocalData");
      return origClear();
    };
    engine.setClearResult({ cleared: true, deferred: false });

    const removed = await auth.signOutAndRemoveData();
    assert.equal(removed.cleared, true);
    assert.equal(removed.deferred, false);
    assert.equal(auth.getUser(), null);
    assert.deepEqual(order, [
      "engine.signOutAndClearLocalData",
      "auth.signOut:local",
    ]);

    // 3. Sign out (keep data): calls engine.stop() BEFORE auth.signOut({ scope: "local" })
    loader.emitAuth("SIGNED_IN", session);
    assert.deepEqual(auth.getUser(), { id: "user-a", email: "a@example.com" });
    const keepOrder = [];
    const origStop = engine.stop;
    engine.stop = () => {
      keepOrder.push("engine.stop");
      origStop();
    };
    loader.client.auth.signOut = async (opts) => {
      keepOrder.push(`auth.signOut:${opts?.scope}`);
      return origSignOut(opts);
    };
    await auth.signOut();
    assert.equal(auth.getUser(), null);
    assert.deepEqual(keepOrder, ["engine.stop", "auth.signOut:local"]);

    auth.destroy();
  });

  test("C-O-01: offline INITIAL_SESSION(null) followed by TOKEN_REFRESHED or USER_UPDATED starts engine once and marks signed in", async () => {
    const storage = createFakeStorage({ [AUTH_STORAGE_KEY]: '{"access_token":"expired"}' });
    const sessionA = { user: { id: "user-a", email: "offline@example.com" } };
    const sessionAUpdated = { user: { id: "user-a", email: "updated@example.com" } };
    const loader = createFakeSupabaseLoader({
      getSession: async () => ({ data: { session: null }, error: null }),
    });
    const { location, history } = createFakeHistoryLocation();
    const engine = createFakeEngine();
    const changes = [];

    const auth = createAuthController({
      config: CONFIG,
      storage,
      location,
      history,
      loadSupabase: loader.loadSupabase,
      engine,
    });
    auth.onChange((snap) => changes.push(snap));
    await auth.init();

    // Offline start emits INITIAL_SESSION(null): user is still null and engine hasn't started
    loader.emitAuth("INITIAL_SESSION", null);
    assert.equal(auth.getUser(), null);
    assert.equal(engine.calls.length, 0);

    // Later, refresh succeeds and emits TOKEN_REFRESHED with a session
    loader.emitAuth("TOKEN_REFRESHED", sessionA);
    assert.deepEqual(auth.getUser(), { id: "user-a", email: "offline@example.com" });
    assert.equal(engine.calls.length, 1);
    assert.deepEqual(engine.calls[0], {
      method: "start",
      userId: "user-a",
      remoteUserId: "user-a",
    });
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0].user, { id: "user-a", email: "offline@example.com" });

    // A subsequent TOKEN_REFRESHED for the same user dedupes (no second engine.start, no spurious notify)
    loader.emitAuth("TOKEN_REFRESHED", sessionA);
    assert.equal(engine.calls.length, 1);
    assert.equal(changes.length, 1);

    // USER_UPDATED updates email without restarting engine for the same user
    loader.emitAuth("USER_UPDATED", sessionAUpdated);
    assert.deepEqual(auth.getUser(), { id: "user-a", email: "updated@example.com" });
    assert.equal(engine.calls.length, 1);
    assert.equal(changes.length, 2);

    // USER_UPDATED after SIGNED_OUT starts the engine once
    loader.emitAuth("SIGNED_OUT", null);
    assert.equal(engine.calls.length, 2);
    assert.equal(engine.calls[1].method, "stop");
    loader.emitAuth("USER_UPDATED", sessionAUpdated);
    assert.equal(engine.calls.length, 3);
    assert.equal(engine.calls[2].method, "start");
    assert.equal(engine.calls[2].userId, "user-a");

    auth.destroy();
  });

  test("C-O-08: signOutAndRemoveData resets startedUserId and restarts engine when clear returns not-cleared and not-deferred", async () => {
    const storage = createFakeStorage({ [AUTH_STORAGE_KEY]: '{"access_token":"tok"}' });
    const session = { user: { id: "user-a", email: "a@example.com" } };
    const loader = createFakeSupabaseLoader({
      getSession: async () => ({ data: { session }, error: null }),
    });
    const { location, history } = createFakeHistoryLocation();
    const engine = createFakeEngine();

    const auth = createAuthController({
      config: CONFIG,
      storage,
      location,
      history,
      loadSupabase: loader.loadSupabase,
      engine,
    });
    await auth.init();
    assert.equal(engine.calls.length, 1);
    assert.equal(engine.calls[0].method, "start");

    // Simulate engine stopping then failing to clear (cleared: false, deferred: false)
    engine.setClearResult({ cleared: false, deferred: false });
    const res = await auth.signOutAndRemoveData();
    assert.equal(res.cleared, false);
    assert.equal(res.deferred, false);
    assert.match(res.error, /Couldn't remove local data/);
    assert.equal(loader.state.signOutCalls.length, 0);
    assert.deepEqual(auth.getUser(), { id: "user-a", email: "a@example.com" });
    // Engine must have been restarted for user-a because signOutAndClearLocalData stopped it
    assert.equal(engine.calls.length, 3);
    assert.equal(engine.calls[1].method, "signOutAndClearLocalData");
    assert.deepEqual(engine.calls[2], {
      method: "start",
      userId: "user-a",
      remoteUserId: "user-a",
    });

    auth.destroy();
  });
});
