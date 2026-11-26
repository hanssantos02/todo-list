const DEFAULT_DB_NAME = "ledger-attachments";
const DEFAULT_STORE_NAME = "images";
export const DEFAULT_GC_GRACE_MS = 24 * 60 * 60 * 1000;

function isQuotaError(error) {
  return Boolean(
    error &&
      (error.name === "QuotaExceededError" ||
        error.code === 22 ||
        error.code === 1014),
  );
}

function parseTimestampMs(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || /^\d+$/.test(trimmed)) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function resolveNowMs(now) {
  const raw = typeof now === "function" ? now() : now;
  const parsed = parseTimestampMs(raw);
  return parsed ?? Date.now();
}

export function createMemoryBackend({
  available = true,
  quotaExceeded = false,
  initial = [],
  now = () => new Date(),
} = {}) {
  const entries = new Map();
  let isAvailable = Boolean(available);
  let failQuota = Boolean(quotaExceeded);

  const isoNow = () => new Date(resolveNowMs(now)).toISOString();

  for (const item of initial) {
    if (Array.isArray(item)) {
      const [id, blob, createdAt] = item;
      entries.set(id, {
        id,
        blob,
        createdAt: item.length >= 3 ? createdAt : isoNow(),
      });
    } else if (item && typeof item === "object") {
      const hasCreatedAt = Object.prototype.hasOwnProperty.call(
        item,
        "createdAt",
      );
      entries.set(item.id, {
        id: item.id,
        blob: item.blob,
        createdAt: hasCreatedAt ? item.createdAt : isoNow(),
      });
    }
  }

  return {
    get available() {
      return isAvailable;
    },
    set available(value) {
      isAvailable = Boolean(value);
    },
    set quotaExceeded(value) {
      failQuota = Boolean(value);
    },
    async checkAvailable() {
      return isAvailable;
    },
    async put(id, blob) {
      if (!isAvailable) throw new Error("Attachment storage is unavailable.");
      if (failQuota) {
        const err = new Error("Storage quota exceeded.");
        err.name = "QuotaExceededError";
        throw err;
      }
      entries.set(id, { id, blob, createdAt: isoNow() });
    },
    async get(id) {
      if (!isAvailable) return null;
      return entries.get(id)?.blob ?? null;
    },
    async delete(id) {
      if (!isAvailable) return;
      entries.delete(id);
    },
    async keys() {
      if (!isAvailable) return [];
      return [...entries.keys()];
    },
    async entries() {
      if (!isAvailable) return [];
      return [...entries.values()].map(({ id, createdAt }) => ({
        id,
        createdAt: createdAt ?? null,
      }));
    },
    async estimate() {
      let usage = 0;
      for (const { blob } of entries.values()) usage += blob?.size || 0;
      return { usage, quota: null };
    },
  };
}

export function createIndexedDBBackend({
  dbName = DEFAULT_DB_NAME,
  storeName = DEFAULT_STORE_NAME,
  indexedDB = globalThis.indexedDB,
} = {}) {
  let dbPromise = null;
  let isAvailable = Boolean(indexedDB);

  function open() {
    if (!indexedDB) {
      isAvailable = false;
      return Promise.reject(new Error("IndexedDB is unavailable."));
    }
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      let request;
      try {
        request = indexedDB.open(dbName, 1);
      } catch (err) {
        isAvailable = false;
        dbPromise = null;
        reject(err);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName, { keyPath: "id" });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        isAvailable = true;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        isAvailable = false;
        dbPromise = null;
        reject(request.error || new Error("Could not open IndexedDB."));
      };
      request.onblocked = () => {
        isAvailable = false;
        dbPromise = null;
        reject(new Error("IndexedDB is blocked."));
      };
    });
    return dbPromise;
  }

  return {
    get available() {
      return isAvailable;
    },
    async checkAvailable() {
      if (!indexedDB) {
        isAvailable = false;
        return false;
      }
      try {
        await open();
        return true;
      } catch {
        isAvailable = false;
        return false;
      }
    },
    async put(id, blob) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        let txError = null;
        tx.oncomplete = () => resolve();
        tx.onabort = () => {
          const err = tx.error || txError || new Error("Write aborted.");
          reject(err);
        };
        tx.onerror = () => {
          txError = tx.error;
        };
        try {
          const req = tx.objectStore(storeName).put({
            id,
            blob,
            createdAt: new Date().toISOString(),
          });
          req.onerror = () => {
            txError = req.error;
          };
        } catch (err) {
          txError = err;
          if (!isQuotaError(err)) {
            try {
              tx.abort();
            } catch {}
          }
          reject(err);
        }
      });
    },
    async get(id) {
      if (!isAvailable) return null;
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readonly");
        const req = tx.objectStore(storeName).get(id);
        req.onsuccess = () => resolve(req.result?.blob ?? null);
        req.onerror = () =>
          reject(req.error || new Error("Could not read image."));
      });
    },
    async delete(id) {
      if (!isAvailable) return;
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        tx.oncomplete = () => resolve();
        tx.onabort = () =>
          reject(tx.error || new Error("Could not delete image."));
        tx.onerror = () =>
          reject(tx.error || new Error("Could not delete image."));
        tx.objectStore(storeName).delete(id);
      });
    },
    async keys() {
      if (!isAvailable) return [];
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readonly");
        const req = tx.objectStore(storeName).getAllKeys();
        req.onsuccess = () => resolve(req.result.map(String));
        req.onerror = () =>
          reject(req.error || new Error("Could not list images."));
      });
    },
    async entries() {
      if (!isAvailable) return [];
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        const result = [];
        tx.onabort = () =>
          reject(tx.error || new Error("Could not list images."));
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) {
            resolve(result);
            return;
          }
          const record = cursor.value;
          result.push({
            id: String(record?.id ?? cursor.key),
            createdAt: record?.createdAt ?? null,
          });
          cursor.continue();
        };
        req.onerror = () =>
          reject(req.error || new Error("Could not list images."));
      });
    },
    async estimate() {
      if (globalThis.navigator?.storage?.estimate) {
        try {
          const result = await globalThis.navigator.storage.estimate();
          return {
            usage: result.usage ?? null,
            quota: result.quota ?? null,
          };
        } catch {}
      }
      return { usage: null, quota: null };
    },
  };
}

export function createAttachmentStore({ backend } = {}) {
  const impl = backend ?? createIndexedDBBackend();
  return {
    get available() {
      return Boolean(impl.available);
    },
    async checkAvailable() {
      if (typeof impl.checkAvailable === "function")
        return Boolean(await impl.checkAvailable());
      return Boolean(impl.available);
    },
    async put(id, blob) {
      return impl.put(id, blob);
    },
    async get(id) {
      return impl.get(id);
    },
    async delete(id) {
      return impl.delete(id);
    },
    async keys() {
      return impl.keys();
    },
    async entries() {
      if (typeof impl.entries === "function") return impl.entries();
      const keys = await impl.keys();
      return keys.map((id) => ({ id, createdAt: null }));
    },
    async estimate() {
      if (typeof impl.estimate === "function") return impl.estimate();
      return { usage: null, quota: null };
    },
  };
}

export function collectReferencedAttachmentIds(projects) {
  const ids = new Set();
  if (!Array.isArray(projects)) return ids;
  for (const project of projects) {
    if (!Array.isArray(project?.todos)) continue;
    for (const todo of project.todos) {
      if (!Array.isArray(todo?.attachments)) continue;
      for (const att of todo.attachments) {
        if (typeof att?.id === "string" && att.id) ids.add(att.id);
      }
    }
  }
  return ids;
}

export async function garbageCollectAttachments(
  attachmentStore,
  projects,
  {
    blocked = false,
    preserveIds = new Set(),
    now = () => new Date(),
    graceMs = DEFAULT_GC_GRACE_MS,
    getProjects = null,
    getPreserveIds = null,
    shouldSkip = null,
    serializeDelete = null,
  } = {},
) {
  if (blocked || !attachmentStore || shouldSkip?.()) {
    return { deleted: [], skipped: true };
  }
  const initialReferenced = collectReferencedAttachmentIds(projects);
  if (getProjects) {
    for (const id of collectReferencedAttachmentIds(getProjects())) {
      initialReferenced.add(id);
    }
  }
  const initialExtraPreserved = getPreserveIds ? getPreserveIds() : new Set();
  if (initialExtraPreserved === null) {
    return { deleted: [], skipped: true };
  }
  const ready = await attachmentStore.checkAvailable();
  if (!ready || shouldSkip?.()) return { deleted: [], skipped: true };
  const nowMs = resolveNowMs(now);
  const effectiveGraceMs =
    typeof graceMs === "number" && Number.isFinite(graceMs) && graceMs >= 0
      ? graceMs
      : DEFAULT_GC_GRACE_MS;
  const storedEntries =
    typeof attachmentStore.entries === "function"
      ? await attachmentStore.entries()
      : (await attachmentStore.keys()).map((id) => ({ id, createdAt: null }));
  if (shouldSkip?.()) return { deleted: [], skipped: true };

  const isProtected = (id) => {
    if (initialReferenced.has(id) || preserveIds.has(id)) return true;
    if (getProjects) {
      const liveReferenced = collectReferencedAttachmentIds(getProjects());
      if (liveReferenced.has(id)) return true;
    }
    if (getPreserveIds) {
      const livePreserved = getPreserveIds();
      if (livePreserved === null) return null;
      if (livePreserved.has(id)) return true;
    }
    return false;
  };

  const deleted = [];
  for (const entry of storedEntries) {
    if (shouldSkip?.()) return { deleted, skipped: true };
    const id = entry?.id;
    if (!id) continue;
    const createdAtMs = parseTimestampMs(entry.createdAt);
    if (createdAtMs === null) continue;
    if (nowMs - createdAtMs < effectiveGraceMs) continue;
    const protectedBefore = isProtected(id);
    if (protectedBefore === null) return { deleted, skipped: true };
    if (protectedBefore) continue;

    const attemptDelete = async () => {
      if (shouldSkip?.()) return "skip";
      const protectedNow = isProtected(id);
      if (protectedNow === null) return "skip";
      if (protectedNow) return "keep";
      await attachmentStore.delete(id);
      return "deleted";
    };

    let outcome;
    if (serializeDelete) {
      try {
        outcome = await serializeDelete(attemptDelete);
      } catch {
        return { deleted, skipped: true };
      }
    } else {
      outcome = await attemptDelete();
    }
    if (outcome === "skip") return { deleted, skipped: true };
    if (outcome === "deleted") deleted.push(id);
  }
  return { deleted, skipped: false };
}
