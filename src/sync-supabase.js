import {
  SyncError,
  canonicalizeTimestamp,
  validateRemoteRow,
} from "./sync.js";

const ATTACHMENTS_BUCKET = "attachments";
const MAX_PULL_LIMIT = 999;
let subscribeTopicCounter = 0;

const PROJECT_WRITE_COLUMNS = [
  "user_id",
  "id",
  "name",
  "position",
  "deleted",
];

const TASK_WRITE_COLUMNS = [
  "user_id",
  "id",
  "project_id",
  "title",
  "description",
  "due_date",
  "priority",
  "completed",
  "created_at",
  "attachments",
  "position",
  "deleted",
];

function parseHttpStatus(value) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) {
    return value;
  }
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
    const n = Number(value.trim());
    if (n >= 100 && n <= 599) return n;
  }
  return null;
}

function getRawErrorText(err, inner) {
  const parts = [];
  for (const val of [
    err?.message,
    err?.details,
    err?.hint,
    err?.error,
    err?.error_description,
    inner?.message,
  ]) {
    if (typeof val === "string" && val) parts.push(val);
  }
  return parts.join(" ");
}

function isStorageNotFound(err) {
  if (!err || typeof err !== "object") return false;
  const code = typeof err.code === "string" ? err.code : "";
  const errorName = typeof err.error === "string" ? err.error : "";
  const message = typeof err.message === "string" ? err.message : "";
  if (code === "NoSuchBucket" || /bucket not found/i.test(message)) {
    return false;
  }
  const status = parseHttpStatus(err.status);
  const statusCode = parseHttpStatus(err.statusCode);
  if (code === "NoSuchKey" || errorName === "not_found") return true;
  if (status === 404 || statusCode === 404) return true;
  if (
    (status === 400 || statusCode === 400 || status === null) &&
    /object not found|not found/i.test(message)
  ) {
    return true;
  }
  return false;
}

function isStorageAlreadyExists(err) {
  if (!err || typeof err !== "object") return false;
  const status = parseHttpStatus(err.status);
  const statusCode = parseHttpStatus(err.statusCode);
  const code = typeof err.code === "string" ? err.code : "";
  const errorName = typeof err.error === "string" ? err.error : "";
  const message = typeof err.message === "string" ? err.message : "";
  if (status === 409 || statusCode === 409) return true;
  if (code === "KeyAlreadyExists" || errorName === "Duplicate") return true;
  if (/already exists|duplicate/i.test(message)) return true;
  return false;
}

export function mapSupabaseError(err, { isOnline } = {}) {
  if (err instanceof SyncError) return err;

  const online =
    typeof isOnline === "function"
      ? isOnline()
      : typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
        ? navigator.onLine
        : true;

  const inner =
    err && typeof err === "object"
      ? err.originalError ?? err.cause ?? null
      : null;

  if (
    online === false ||
    err instanceof TypeError ||
    inner instanceof TypeError
  ) {
    return new SyncError("offline", "Offline.");
  }

  const status = parseHttpStatus(err?.status) ?? parseHttpStatus(inner?.status);
  const statusCode = parseHttpStatus(err?.statusCode);
  const effectiveStatus = status ?? statusCode;
  const code =
    typeof err?.code === "string"
      ? err.code.trim()
      : typeof err?.error === "string"
        ? err.error.trim()
        : "";
  const rawMsg = getRawErrorText(err, inner);

  if (
    /failed to fetch|networkerror|network request failed|load failed|err_internet_disconnected|fetch failed/i.test(
      rawMsg,
    )
  ) {
    return new SyncError("offline", "Offline.");
  }

  // Storage 413 or quota / bucket-size error
  if (
    effectiveStatus === 413 ||
    statusCode === 413 ||
    /^(?:EntityTooLarge|PayloadTooLarge)$/i.test(code) ||
    /payload too large|entity too large|quota|bucket.*size|exceeded the maximum allowed size|storage limit/i.test(
      rawMsg,
    )
  ) {
    return new SyncError("quota", "Cloud storage limit reached.");
  }

  // Auth / RLS / JWT denial
  if (
    effectiveStatus === 401 ||
    effectiveStatus === 403 ||
    statusCode === 401 ||
    statusCode === 403 ||
    code === "42501" ||
    /^PGRST30[123]$/i.test(code) ||
    /^InvalidJWT$/i.test(code) ||
    /\bjwt\b|invalid token|token.*expired|row-level security|permission denied|unauthorized|forbidden/i.test(
      rawMsg,
    )
  ) {
    return new SyncError("access_denied", "Sign in again to sync.");
  }

  // Transient server errors, timeouts, rate limits
  if (
    (effectiveStatus !== null && effectiveStatus >= 500 && effectiveStatus <= 599) ||
    (statusCode !== null && statusCode >= 500 && statusCode <= 599) ||
    effectiveStatus === 408 ||
    effectiveStatus === 429 ||
    statusCode === 408 ||
    statusCode === 429 ||
    err?.name === "AbortError" ||
    err?.name === "TimeoutError" ||
    inner?.name === "AbortError" ||
    inner?.name === "TimeoutError" ||
    /timeout|timed out|too many requests|rate limit|service unavailable|bad gateway|gateway timeout/i.test(
      rawMsg,
    )
  ) {
    return new SyncError("transient", "Sync temporarily unavailable.");
  }

  // Missing RPC function / schema cache mismatch (e.g. migration 002 not applied)
  if (/^(?:PGRST202|PGRST204|42883)$/i.test(code)) {
    return new SyncError("invalid_data", "Sync server setup is incomplete.");
  }

  // Client / constraint / validation errors
  if (
    effectiveStatus === 400 ||
    effectiveStatus === 409 ||
    statusCode === 400 ||
    statusCode === 409 ||
    /^22[0-9A-Z]{3}$/i.test(code) ||
    /^23[0-9A-Z]{3}$/i.test(code) ||
    /^PGRST1\d\d$/i.test(code)
  ) {
    return new SyncError("invalid_data", "Sync data was rejected by the server.");
  }

  return new SyncError("transient", "Sync temporarily unavailable.");
}

function validateTable(table) {
  if (table !== "projects" && table !== "tasks") {
    throw new SyncError("invalid_data", "Unknown sync table.");
  }
}

function encodeBlobPath(userId, id) {
  if (typeof id !== "string" || !id.trim() || id.includes("/")) {
    throw new SyncError("invalid_data", "Invalid attachment ID.");
  }
  return `${userId}/${encodeURIComponent(id)}`;
}

function pickWriteRow(table, row, userId) {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    throw new SyncError("invalid_data", "Row must be an object.");
  }
  if (row.user_id !== userId) {
    throw new SyncError("invalid_data", "Row user does not match active account.");
  }
  if (typeof row.id !== "string" || !row.id.trim()) {
    throw new SyncError("invalid_data", "Row missing valid ID.");
  }
  const columns =
    table === "projects" ? PROJECT_WRITE_COLUMNS : TASK_WRITE_COLUMNS;
  const out = {};
  for (const col of columns) {
    if (Object.hasOwn(row, col) && row[col] !== undefined) {
      out[col] = row[col];
    }
  }
  return out;
}

function normalizePushedRow(table, rawRow, userId) {
  if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) {
    throw new SyncError("transient", "Incomplete sync acknowledgement.");
  }
  if (rawRow.user_id !== userId) {
    throw new SyncError("access_denied", "Received row belonging to another account.");
  }
  const updated_at = canonicalizeTimestamp(rawRow.updated_at);
  const columns =
    table === "projects" ? PROJECT_WRITE_COLUMNS : TASK_WRITE_COLUMNS;
  const out = {};
  for (const col of columns) {
    if (Object.hasOwn(rawRow, col)) {
      out[col] = rawRow[col];
    }
  }
  out.updated_at = updated_at;
  return out;
}

export function createSupabaseRemote({ client, userId, isOnline } = {}) {
  if (!client || typeof client !== "object") {
    throw new SyncError("invalid_data", "Remote adapter requires a client.");
  }
  if (typeof userId !== "string" || !userId.trim() || userId.includes("/")) {
    throw new SyncError("invalid_data", "Remote adapter requires a valid user ID.");
  }

  const mapErr = (err) => mapSupabaseError(err, { isOnline });

  const remote = {};
  Object.defineProperty(remote, "userId", {
    value: userId,
    writable: false,
    enumerable: true,
    configurable: false,
  });

  remote.pushRows = async function pushRows(table, rows) {
    validateTable(table);
    if (!Array.isArray(rows)) {
      throw new SyncError("invalid_data", "Rows must be a list.");
    }
    if (rows.length === 0) return [];

    // Validate every row and strip updated_at before any network call.
    const payload = [];
    const submittedIds = new Set();
    for (const row of rows) {
      const clean = pickWriteRow(table, row, userId);
      if (submittedIds.has(clean.id)) {
        throw new SyncError("invalid_data", "Duplicate row ID in sync batch.");
      }
      submittedIds.add(clean.id);
      payload.push(clean);
    }

    let response;
    try {
      response = await client
        .from(table)
        .upsert(payload, { onConflict: "user_id,id" })
        .select();
    } catch (err) {
      throw mapErr(err);
    }

    if (response?.error) {
      throw mapErr(response.error);
    }

    const data = response?.data;
    if (!Array.isArray(data) || data.length !== submittedIds.size) {
      throw new SyncError("transient", "Incomplete sync acknowledgement.");
    }

    const seenIds = new Set();
    const committed = [];
    for (const rawRow of data) {
      if (
        !rawRow ||
        typeof rawRow !== "object" ||
        typeof rawRow.id !== "string" ||
        !submittedIds.has(rawRow.id) ||
        seenIds.has(rawRow.id)
      ) {
        throw new SyncError("transient", "Incomplete sync acknowledgement.");
      }
      seenIds.add(rawRow.id);
      committed.push(normalizePushedRow(table, rawRow, userId));
    }

    if (seenIds.size !== submittedIds.size) {
      throw new SyncError("transient", "Incomplete sync acknowledgement.");
    }

    return committed;
  };

  remote.pullSince = async function pullSince(table, after, limit) {
    validateTable(table);
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new SyncError("invalid_data", "Pull limit must be a positive integer.");
    }
    const effectiveLimit = Math.min(limit, MAX_PULL_LIMIT);
    let afterTs = null;
    let afterId = "";
    if (after !== null && after !== undefined) {
      if (
        typeof after !== "object" ||
        typeof after.updated_at !== "string" ||
        typeof after.id !== "string"
      ) {
        throw new SyncError("invalid_data", "Invalid pull cursor.");
      }
      afterTs = after.updated_at;
      afterId = after.id;
    }

    let response;
    try {
      response = await client.rpc(`ledger_pull_${table}`, {
        after_ts: afterTs,
        after_id: afterId,
        lim: effectiveLimit + 1,
      });
    } catch (err) {
      throw mapErr(err);
    }

    if (response?.error) {
      throw mapErr(response.error);
    }

    const data = response?.data;
    if (!Array.isArray(data)) {
      throw new SyncError("transient", "Unexpected pull response.");
    }

    const more = data.length > effectiveLimit;
    const sliced = data.slice(0, effectiveLimit);
    const rows = sliced.map((rawRow) => validateRemoteRow(table, rawRow, userId));
    return { rows, more };
  };

  remote.hasBlob = async function hasBlob(id) {
    const path = encodeBlobPath(userId, id);
    const bucket = client.storage.from(ATTACHMENTS_BUCKET);

    if (typeof bucket.exists === "function") {
      let response;
      try {
        response = await bucket.exists(path);
      } catch (err) {
        if (isStorageNotFound(err)) return false;
        throw mapErr(err);
      }
      if (response?.data === true && !response?.error) return true;
      if (response?.data === false) {
        if (!response.error || isStorageNotFound(response.error)) return false;
        throw mapErr(response.error);
      }
      if (response?.error) {
        if (isStorageNotFound(response.error)) return false;
        throw mapErr(response.error);
      }
      return Boolean(response?.data);
    }

    const encodedName = encodeURIComponent(id);
    let response;
    try {
      response = await bucket.list(userId, { search: encodedName, limit: 100 });
    } catch (err) {
      throw mapErr(err);
    }
    if (response?.error) {
      throw mapErr(response.error);
    }
    const entries = Array.isArray(response?.data) ? response.data : [];
    return entries.some((entry) => entry && entry.name === encodedName);
  };

  remote.uploadBlob = async function uploadBlob(id, blob) {
    const path = encodeBlobPath(userId, id);
    if (!blob || typeof blob.arrayBuffer !== "function") {
      throw new SyncError("invalid_data", "Image upload requires binary data.");
    }

    let response;
    try {
      response = await client.storage
        .from(ATTACHMENTS_BUCKET)
        .upload(path, blob, {
          upsert: false,
          contentType: blob.type || "application/octet-stream",
        });
    } catch (err) {
      if (isStorageAlreadyExists(err)) return;
      throw mapErr(err);
    }

    if (response?.error) {
      if (isStorageAlreadyExists(response.error)) return;
      throw mapErr(response.error);
    }
  };

  remote.downloadBlob = async function downloadBlob(id) {
    const path = encodeBlobPath(userId, id);

    let response;
    try {
      response = await client.storage.from(ATTACHMENTS_BUCKET).download(path);
    } catch (err) {
      if (isStorageNotFound(err)) return null;
      throw mapErr(err);
    }

    if (response?.error) {
      if (isStorageNotFound(response.error)) return null;
      throw mapErr(response.error);
    }

    return response?.data ?? null;
  };

  remote.subscribe = function subscribe(wake) {
    if (typeof wake !== "function") {
      throw new SyncError("invalid_data", "subscribe requires a wake callback.");
    }

    let active = true;
    let notifiedDisconnect = false;

    const triggerWake = () => {
      if (!active) return;
      try {
        wake();
      } catch {}
    };

    const topic = `ledger-${userId}-${++subscribeTopicCounter}`;
    const channel = client
      .channel(topic)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "projects",
          filter: `user_id=eq.${userId}`,
        },
        triggerWake,
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "tasks",
          filter: `user_id=eq.${userId}`,
        },
        triggerWake,
      )
      .subscribe((status) => {
        if (!active) return;
        if (status === "SUBSCRIBED") {
          notifiedDisconnect = false;
          return;
        }
        if (
          (status === "CHANNEL_ERROR" ||
            status === "TIMED_OUT" ||
            status === "CLOSED") &&
          !notifiedDisconnect
        ) {
          notifiedDisconnect = true;
          triggerWake();
        }
      });

    return () => {
      if (!active) return;
      active = false;
      try {
        const res = client.removeChannel(channel);
        if (res && typeof res.catch === "function") res.catch(() => {});
      } catch {}
    };
  };

  return remote;
}

const ERROR_URL_PARAMS = ["error", "error_code", "error_description"];
const CLEAN_URL_PARAMS = ["code", "sb_flow_id", ...ERROR_URL_PARAMS];

export function cleanAuthUrlParams(location, history) {
  if (typeof history?.replaceState !== "function" || !location) return false;
  let url;
  try {
    url =
      typeof location.href === "string" && location.href
        ? new URL(location.href)
        : new URL(
            `${location.origin}${location.pathname || "/"}${location.search || ""}${location.hash || ""}`,
          );
  } catch {
    return false;
  }
  let changed = false;
  for (const param of CLEAN_URL_PARAMS) {
    if (url.searchParams.has(param)) {
      url.searchParams.delete(param);
      changed = true;
    }
  }
  if (
    url.hash.length > 1 &&
    /(?:^|&)(?:error|error_code|error_description)=/.test(url.hash.slice(1))
  ) {
    const hashParams = new URLSearchParams(url.hash.slice(1));
    let hashChanged = false;
    for (const param of ERROR_URL_PARAMS) {
      if (hashParams.has(param)) {
        hashParams.delete(param);
        hashChanged = true;
      }
    }
    if (hashChanged) {
      url.hash = hashParams.toString() ? `#${hashParams.toString()}` : "";
      changed = true;
    }
  }
  if (!changed) return false;
  try {
    history.replaceState(history.state ?? null, "", url.toString());
    return true;
  } catch {
    return false;
  }
}

export function mapAuthOtpError(err, rateLimitMessage) {
  if (
    err?.status === 429 ||
    String(err?.statusCode) === "429" ||
    /rate_limit|too_many/i.test(err?.code || "") ||
    /rate limit|too many|429|you can only request this after/i.test(err?.message || "")
  ) {
    return rateLimitMessage;
  }
  if (
    (typeof navigator !== "undefined" && navigator.onLine === false) ||
    err instanceof TypeError ||
    err?.cause instanceof TypeError ||
    /failed to fetch|networkerror|network request failed|load failed|fetch failed/i.test(
      err?.message || "",
    )
  ) {
    return "You're offline. Try again when you're back online.";
  }
  return "Couldn't send sign-in link. Try again.";
}

export function createSupabaseAuthBridge({
  sbMod,
  config,
  storageKey,
  storage,
  location,
  history,
  createRemote,
  buildRedirectTo,
  messages,
  getEngine,
  isDestroyed,
  onState,
}) {
  const createClientFn = sbMod?.createClient ?? sbMod?.default?.createClient;
  if (typeof createClientFn !== "function") {
    throw new Error("Could not load sign-in service.");
  }
  const remoteFactory = createRemote ?? createSupabaseRemote;
  const client = createClientFn(config.url, config.anonKey, {
    auth: {
      flowType: "pkce",
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      storageKey,
    },
  });

  let currentUser = null;
  let startedUserId = null;
  let authSub = null;

  function startEngineForUser(userId) {
    const eng = getEngine();
    if (!eng || isDestroyed() || startedUserId === userId) return;
    startedUserId = userId;
    const remote = remoteFactory({ client, userId });
    Promise.resolve(eng.start({ userId, remote })).catch(() => {});
  }

  function handleSession(event, session) {
    if (isDestroyed()) return;
    if (event === "SIGNED_OUT") {
      const changed = currentUser !== null || startedUserId !== null;
      currentUser = null;
      startedUserId = null;
      getEngine()?.stop();
      if (changed) onState({ user: null });
      return;
    }
    if (
      (event === "SIGNED_IN" ||
        event === "INITIAL_SESSION" ||
        event === "TOKEN_REFRESHED" ||
        event === "USER_UPDATED") &&
      session?.user?.id
    ) {
      const next = {
        id: session.user.id,
        email: typeof session.user.email === "string" ? session.user.email : "",
      };
      const changed =
        !currentUser ||
        currentUser.id !== next.id ||
        currentUser.email !== next.email;
      currentUser = next;
      startEngineForUser(next.id);
      onState({ user: next, error: null, forceNotify: changed });
    }
  }

  if (typeof client.auth?.onAuthStateChange === "function") {
    const sub = client.auth.onAuthStateChange(handleSession);
    authSub = sub?.data?.subscription ?? sub?.subscription ?? null;
  }

  async function finishLocalSignOut() {
    startedUserId = null;
    currentUser = null;
    if (typeof client.auth?.signOut === "function") {
      try {
        await client.auth.signOut({ scope: "local" });
      } catch {}
    } else {
      try {
        storage?.removeItem?.(storageKey);
      } catch {}
    }
    onState({ user: null, error: null, forceNotify: true });
  }

  function syncAttachedEngine() {
    if (currentUser && startedUserId !== currentUser.id) {
      startEngineForUser(currentUser.id);
    }
  }

  return {
    syncAttachedEngine,
    async completeInit({ hasCode, hasError }) {
      let initError = null;
      if (client.auth?.initializePromise) {
        try {
          initError = (await client.auth.initializePromise)?.error ?? null;
        } catch (err) {
          initError = err;
        }
      }
      let session = null;
      let sessionError = null;
      if (typeof client.auth?.getSession === "function") {
        try {
          const res = await client.auth.getSession();
          session = res?.data?.session ?? null;
          sessionError = res?.error ?? null;
        } catch (err) {
          sessionError = err;
        }
      }
      if (isDestroyed()) return;
      if (hasCode || hasError) cleanAuthUrlParams(location, history);
      if (session?.user?.id && !initError) {
        handleSession("INITIAL_SESSION", session);
      } else if (
        (hasCode || hasError) &&
        (initError || sessionError || hasError || (hasCode && !session))
      ) {
        onState({ error: messages.expired, forceNotify: true });
      }
    },
    async signIn(email) {
      try {
        const { error } = await client.auth.signInWithOtp({
          email,
          options: { emailRedirectTo: buildRedirectTo(location) },
        });
        if (error) return { ok: false, error: mapAuthOtpError(error, messages.rateLimit) };
        onState({ error: null, forceNotify: true });
        return { ok: true, message: messages.sent };
      } catch (err) {
        return { ok: false, error: mapAuthOtpError(err, messages.rateLimit) };
      }
    },
    async signOut() {
      getEngine()?.stop();
      await finishLocalSignOut();
      return { ok: true };
    },
    async signOutAndRemoveData() {
      const eng = getEngine();
      if (typeof eng?.signOutAndClearLocalData === "function") {
        const res = await eng.signOutAndClearLocalData();
        if (res?.deferred) {
          return { cleared: false, deferred: true, error: "Close the open editor first." };
        }
        if (!res?.cleared) {
          startedUserId = null;
          syncAttachedEngine();
          return { cleared: false, deferred: false, error: "Couldn't remove local data. Try again." };
        }
      }
      await finishLocalSignOut();
      return { cleared: true, deferred: false };
    },
    destroy() {
      try {
        authSub?.unsubscribe?.();
      } catch {}
      authSub = null;
    },
  };
}
