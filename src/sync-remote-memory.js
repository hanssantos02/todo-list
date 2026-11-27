// Test-only in-memory sync server and remote adapter.
// MUST stay out of the production entry graph (src/index.js).
import {
  SyncError,
  addOneMicrosecond,
  canonicalizeTimestamp,
  compareKey,
  compareTimestamps,
  compareUtf8,
  formatTimestampUs,
  parseTimestampUs,
  validateProjectWrite,
  validateTaskWrite,
} from "./sync.js";

function clone(value) {
  return structuredClone(value);
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function createFakeClock(startIso = "2026-11-26T10:00:00.000000Z") {
  let currentUs = parseTimestampUs(startIso);
  let frozen = false;
  let stepUs = 1000n; // 1 ms default step per stamp when not frozen

  return {
    stamp() {
      const value = formatTimestampUs(currentUs);
      if (!frozen) currentUs += stepUs;
      return value;
    },
    peek() {
      return formatTimestampUs(currentUs);
    },
    set(iso) {
      currentUs = parseTimestampUs(iso);
    },
    advanceMs(ms) {
      currentUs += BigInt(Math.trunc(ms)) * 1000n;
    },
    advanceUs(us) {
      currentUs += BigInt(us);
    },
    freeze(value = true) {
      frozen = Boolean(value);
    },
    setStepUs(us) {
      stepUs = BigInt(us);
    },
  };
}

export function createMemoryServer({ clock = createFakeClock() } = {}) {
  const users = new Map(); // userId -> { projects: Map, tasks: Map, blobs: Map, subscribers: Set }
  const serverTrace = [];

  function ensureUser(userId) {
    if (!users.has(userId)) {
      users.set(userId, {
        projects: new Map(),
        tasks: new Map(),
        blobs: new Map(),
        subscribers: new Set(),
      });
    }
    return users.get(userId);
  }

  function fanOutHints(userId, sourceClient = null) {
    const bucket = ensureUser(userId);
    for (const sub of [...bucket.subscribers]) {
      if (sub.client && !sub.client.online) continue;
      if (sub.client && sub.client.suppressHints) continue;
      const count = sub.client ? sub.client.duplicateHints : 1;
      for (let i = 0; i < count; i++) {
        try {
          sub.wake({ sourceClient });
        } catch {}
      }
    }
  }

  function commitRow(
    userId,
    table,
    rawRow,
    { updatedAtOverride = null, allowSameTimestamp = false, txStartStamp = null } = {},
  ) {
    const bucket = ensureUser(userId);
    const map = table === "projects" ? bucket.projects : bucket.tasks;
    const existing = map.get(rawRow.id);

    let updated_at;
    if (updatedAtOverride !== null) {
      updated_at = canonicalizeTimestamp(updatedAtOverride);
    } else {
      const stamped = txStartStamp ?? canonicalizeTimestamp(clock.stamp());
      if (existing && !allowSameTimestamp) {
        const minNext = addOneMicrosecond(existing.updated_at);
        updated_at =
          compareTimestamps(stamped, minNext) >= 0 ? stamped : minNext;
      } else {
        updated_at = stamped;
      }
    }

    const stored = { ...clone(rawRow), user_id: userId, updated_at };
    map.set(stored.id, stored);
    serverTrace.push({
      op: "commit",
      userId,
      table,
      id: stored.id,
      deleted: stored.deleted,
      updated_at,
    });
    return clone(stored);
  }

  function connect(userId) {
    if (typeof userId !== "string" || !userId.trim()) {
      throw new SyncError("invalid_data", "connect() requires a valid userId.");
    }
    ensureUser(userId);

    const state = {
      online: true,
      suppressHints: false,
      duplicateHints: 1,
      failRules: new Map(), // method -> Array<rule>
      pauseGates: new Map(), // method -> Array<gate>
      trace: [],
      allowSameTimestamp: false,
    };

    function record(method, detail = {}) {
      const entry = { userId, method, ...detail };
      state.trace.push(entry);
      serverTrace.push(entry);
    }

    async function maybePause(method, detail) {
      const queue = state.pauseGates.get(method);
      if (!queue || queue.length === 0) return null;
      const gate = queue.shift();
      gate.started(detail);
      return gate.wait;
    }

    function popFailRule(method) {
      const queue = state.failRules.get(method);
      if (!queue || queue.length === 0) return null;
      return queue.shift();
    }

    function checkOnline() {
      if (!state.online) {
        throw new SyncError("offline", "Device is offline.");
      }
    }

    const remote = {};
    Object.defineProperty(remote, "userId", {
      value: userId,
      writable: false,
      enumerable: true,
      configurable: false,
    });

    remote.pushRows = async function pushRows(table, rows) {
      record("pushRows", { table, count: Array.isArray(rows) ? rows.length : 0 });
      if (table !== "projects" && table !== "tasks") {
        throw new SyncError("invalid_data", `Invalid table: ${table}`);
      }
      if (!Array.isArray(rows)) {
        throw new SyncError("invalid_data", "pushRows expects an array.");
      }

      const nextPauseGate = state.pauseGates.get("pushRows")?.[0];
      const txStartStamp = nextPauseGate?.stampAtStart
        ? canonicalizeTimestamp(clock.stamp())
        : null;
      const pauseOverride = await maybePause("pushRows", {
        table,
        rows: clone(rows),
        txStartStamp,
      });
      checkOnline();

      const failRule = popFailRule("pushRows");
      if (failRule && failRule.failAfterK === undefined) {
        throw failRule.error;
      }

      // Validate all rows before committing (or prefix up to failAfterK).
      const validated = rows.map((row) => {
        if (!row || typeof row !== "object") {
          throw new SyncError("invalid_data", "Row must be an object.");
        }
        if (row.user_id !== userId) {
          throw new SyncError("access_denied", "Row user_id does not match authenticated user.");
        }
        return table === "projects"
          ? validateProjectWrite(row, { requireUserId: true })
          : validateTaskWrite(row, { requireUserId: true });
      });

      const limit =
        failRule && typeof failRule.failAfterK === "number"
          ? Math.max(0, Math.min(failRule.failAfterK, validated.length))
          : validated.length;

      const committed = [];
      for (let i = 0; i < limit; i++) {
        committed.push(
          commitRow(userId, table, validated[i], {
            allowSameTimestamp: state.allowSameTimestamp,
            txStartStamp,
          }),
        );
      }

      if (committed.length > 0) {
        fanOutHints(userId, state);
      }

      if (failRule && typeof failRule.failAfterK === "number") {
        throw failRule.error;
      }
      if (pauseOverride !== null && pauseOverride !== undefined) {
        return pauseOverride;
      }
      return committed;
    };

    remote.pullSince = async function pullSince(table, after, limit) {
      record("pullSince", { table, after: after ? { ...after } : null, limit });
      if (table !== "projects" && table !== "tasks") {
        throw new SyncError("invalid_data", `Invalid table: ${table}`);
      }
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new SyncError("invalid_data", "limit must be a positive integer.");
      }

      const pauseOverride = await maybePause("pullSince", { table, after, limit });
      checkOnline();

      const failRule = popFailRule("pullSince");
      if (failRule) throw failRule.error;

      if (pauseOverride !== null && pauseOverride !== undefined) {
        return pauseOverride;
      }

      let afterKey = null;
      if (after !== null && after !== undefined) {
        if (
          typeof after !== "object" ||
          typeof after.updated_at !== "string" ||
          typeof after.id !== "string"
        ) {
          throw new SyncError("invalid_data", "Invalid pull cursor.");
        }
        afterKey = {
          updated_at: canonicalizeTimestamp(after.updated_at),
          id: after.id,
        };
      }

      const bucket = ensureUser(userId);
      const map = table === "projects" ? bucket.projects : bucket.tasks;
      const all = [...map.values()].sort(compareKey);
      const filtered = afterKey
        ? all.filter((row) => compareKey(row, afterKey) > 0)
        : all;
      const sliced = filtered.slice(0, limit).map((row) => clone(row));
      return {
        rows: sliced,
        more: filtered.length > limit,
      };
    };

    remote.hasBlob = async function hasBlob(id) {
      record("hasBlob", { id });
      if (typeof id !== "string" || !id.trim()) {
        throw new SyncError("invalid_data", "Invalid attachment ID.");
      }
      await maybePause("hasBlob", { id });
      checkOnline();
      const failRule = popFailRule("hasBlob");
      if (failRule) throw failRule.error;
      return ensureUser(userId).blobs.has(id);
    };

    remote.uploadBlob = async function uploadBlob(id, blob) {
      record("uploadBlob", { id, size: blob?.size ?? 0 });
      if (typeof id !== "string" || !id.trim()) {
        throw new SyncError("invalid_data", "Invalid attachment ID.");
      }
      if (!blob || typeof blob.arrayBuffer !== "function") {
        throw new SyncError("invalid_data", "uploadBlob requires a Blob.");
      }
      await maybePause("uploadBlob", { id });
      checkOnline();
      const failRule = popFailRule("uploadBlob");
      if (failRule) throw failRule.error;

      const bytes = new Uint8Array(await blob.arrayBuffer());
      const bucket = ensureUser(userId);
      const existing = bucket.blobs.get(id);
      if (existing) {
        if (existing.type === (blob.type || "") && bytesEqual(existing.bytes, bytes)) {
          return;
        }
        throw new SyncError(
          "invalid_data",
          "Cannot overwrite existing blob with different bytes.",
        );
      }
      bucket.blobs.set(id, {
        bytes,
        type: blob.type || "",
      });
    };

    remote.downloadBlob = async function downloadBlob(id) {
      record("downloadBlob", { id });
      if (typeof id !== "string" || !id.trim()) {
        throw new SyncError("invalid_data", "Invalid attachment ID.");
      }
      const pauseOverride = await maybePause("downloadBlob", { id });
      checkOnline();
      const failRule = popFailRule("downloadBlob");
      if (failRule) throw failRule.error;
      if (pauseOverride !== null && pauseOverride !== undefined) {
        return pauseOverride;
      }
      const entry = ensureUser(userId).blobs.get(id);
      if (!entry) return null;
      return new Blob([entry.bytes.slice()], { type: entry.type });
    };

    remote.subscribe = function subscribe(wake) {
      record("subscribe");
      const bucket = ensureUser(userId);
      const entry = { wake, client: state };
      bucket.subscribers.add(entry);
      return () => {
        record("unsubscribe");
        bucket.subscribers.delete(entry);
      };
    };

    // Test-only harness controls (never accessed by src/sync.js).
    remote.setOnline = (online) => {
      state.online = Boolean(online);
    };
    remote.disconnect = () => {
      state.online = false;
    };
    remote.reconnect = () => {
      state.online = true;
    };
    remote.setSuppressHints = (flag) => {
      state.suppressHints = Boolean(flag);
    };
    remote.setDuplicateHints = (count) => {
      state.duplicateHints = Math.max(0, Number(count) || 0);
    };
    remote.setAllowSameTimestamp = (flag) => {
      state.allowSameTimestamp = Boolean(flag);
    };
    remote.failNext = (method, errorOrSpec) => {
      if (!state.failRules.has(method)) state.failRules.set(method, []);
      const rule =
        errorOrSpec instanceof Error
          ? { error: errorOrSpec }
          : errorOrSpec && typeof errorOrSpec === "object" && "error" in errorOrSpec
            ? errorOrSpec
            : {
                error: new SyncError(
                  typeof errorOrSpec === "string" ? errorOrSpec : "transient",
                  `Injected ${method} failure`,
                ),
              };
      state.failRules.get(method).push(rule);
    };
    remote.pauseNext = (method, { stampAtStart = false } = {}) => {
      if (!state.pauseGates.has(method)) state.pauseGates.set(method, []);
      let resolveWait;
      let rejectWait;
      let resolveStarted;
      const wait = new Promise((res, rej) => {
        resolveWait = res;
        rejectWait = rej;
      });
      const startedPromise = new Promise((res) => {
        resolveStarted = res;
      });
      state.pauseGates.get(method).push({
        wait,
        stampAtStart: Boolean(stampAtStart),
        started: (detail) => resolveStarted(detail),
      });
      return {
        started: startedPromise,
        release: (override = undefined) => resolveWait(override),
        reject: (err) => rejectWait(err),
      };
    };
    remote.getTrace = () => clone(state.trace);
    remote.clearTrace = () => {
      state.trace.length = 0;
    };

    return remote;
  }

  return {
    clock,
    connect,
    // Test-only direct server helpers (delayed transactions, corrupt rows, inspection).
    injectRow(userId, table, row, { updated_at = null, notify = false, raw = false } = {}) {
      const bucket = ensureUser(userId);
      const map = table === "projects" ? bucket.projects : bucket.tasks;
      if (raw) {
        const stored = clone(row);
        if (updated_at !== null) stored.updated_at = updated_at;
        map.set(stored.id, stored);
        if (notify) fanOutHints(userId);
        return clone(stored);
      }
      const committed = commitRow(
        userId,
        table,
        { ...row, user_id: userId },
        {
          updatedAtOverride: updated_at,
          allowSameTimestamp: updated_at !== null,
        },
      );
      if (notify) fanOutHints(userId);
      return committed;
    },
    async injectBlob(userId, id, blob) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      ensureUser(userId).blobs.set(id, { bytes, type: blob.type || "" });
    },
    inspect(userId) {
      const bucket = ensureUser(userId);
      return {
        projects: [...bucket.projects.values()]
          .sort((a, b) => compareUtf8(a.id, b.id))
          .map(clone),
        tasks: [...bucket.tasks.values()]
          .sort((a, b) => compareUtf8(a.id, b.id))
          .map(clone),
        blobIds: [...bucket.blobs.keys()].sort(compareUtf8),
        subscriberCount: bucket.subscribers.size,
      };
    },
    getTrace() {
      return clone(serverTrace);
    },
    clearTrace() {
      serverTrace.length = 0;
    },
  };
}
