import { createProject } from "./project.js";
import {
  MAX_ATTACHMENTS_PER_TASK,
  STORAGE_KEY,
  assertSafeKeys,
  encodeBase64,
  exportBackup,
  normalizeProjects,
  readProjects,
  saveProjects,
} from "./storage.js";
import { collectReferencedAttachmentIds } from "./attachments.js";

export const OUTBOX_KEY = "ledger-sync-outbox";
export const APPLIED_KEY = "ledger-sync-applied";
export const LEDGER_HASH_KEY = "ledger-sync-ledger-hash";
export const STATUS_KEY = "ledger-sync-status";
export const STATE_KEY_PREFIX = "ledger-sync-state:";
export const LEADER_LOCK_NAME = "ledger-sync-leader";
export const WRITE_LOCK_NAME = "ledger-sync-write";

export const SYNC_DEBOUNCE_MS = 1000;
export const SYNC_POLL_INTERVAL_MS = 60_000;
export const FULL_RECONCILE_INTERVAL_MS = 15 * 60_000;
export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_MAX_MS = 60_000;
export const PUSH_BATCH_SIZE = 100;
export const PULL_PAGE_SIZE = 100;
export const PULL_OVERLAP_MS = 5000;

const ALLOWED_PRIORITIES = new Set(["low", "medium", "high"]);
const ALLOWED_ATTACHMENT_TYPES = new Set([
  "image/webp",
  "image/jpeg",
  "image/png",
]);
const ASCII_RE = /^[\x00-\x7f]*$/;
const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)$/i;

const utf8Encoder = new TextEncoder();

export class SyncError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = "SyncError";
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  return structuredClone(value);
}

// Bytewise UTF-8 string comparison (matches Postgres COLLATE "C" / UTF-8 byte order).
export function compareUtf8(a, b) {
  if (a === b) return 0;
  if (ASCII_RE.test(a) && ASCII_RE.test(b)) {
    return a < b ? -1 : 1;
  }
  const ab = utf8Encoder.encode(a);
  const bb = utf8Encoder.encode(b);
  const len = Math.min(ab.length, bb.length);
  for (let i = 0; i < len; i++) {
    if (ab[i] !== bb[i]) return ab[i] < bb[i] ? -1 : 1;
  }
  return ab.length < bb.length ? -1 : 1;
}

function daysInMonth(year, month) {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

export function parseTimestampUs(value) {
  if (typeof value !== "string") {
    throw new SyncError("invalid_data", "Timestamp must be a string.");
  }
  const match = TIMESTAMP_RE.exec(value.trim());
  if (!match) {
    throw new SyncError("invalid_data", "Invalid timestamp format.");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] || "";
  const tz = match[8];

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw new SyncError("invalid_data", "Out-of-range timestamp.");
  }

  let micros = 0;
  if (fracRaw.length > 0) {
    if (fracRaw.length > 6 && /[^0]/.test(fracRaw.slice(6))) {
      throw new SyncError("invalid_data", "Timestamp precision exceeds microseconds.");
    }
    micros = Number(fracRaw.slice(0, 6).padEnd(6, "0"));
  }

  let offsetMinutes = 0;
  if (tz.toUpperCase() !== "Z") {
    const sign = tz[0] === "-" ? -1 : 1;
    const digits = tz.slice(1).replace(":", "");
    const tzHours = Number(digits.slice(0, 2));
    const tzMins = digits.length === 4 ? Number(digits.slice(2, 4)) : 0;
    if (tzHours > 23 || tzMins > 59) {
      throw new SyncError("invalid_data", "Invalid timestamp timezone offset.");
    }
    offsetMinutes = sign * (tzHours * 60 + tzMins);
  }

  const epochMs =
    Date.UTC(year, month - 1, day, hour, minute, second) -
    offsetMinutes * 60_000;
  return BigInt(epochMs) * 1000n + BigInt(micros);
}

export function formatTimestampUs(us) {
  const big = BigInt(us);
  let epochMs = big / 1000n;
  let micros = Number(big % 1000n);
  if (micros < 0) {
    micros += 1000;
    epochMs -= 1n;
  }
  const d = new Date(Number(epochMs));
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const da = String(d.getUTCDate()).padStart(2, "0");
  const h = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  const s = String(d.getUTCSeconds()).padStart(2, "0");
  const ms = d.getUTCMilliseconds();
  const totalMicros = String(ms * 1000 + micros).padStart(6, "0");
  return `${y}-${mo}-${da}T${h}:${mi}:${s}.${totalMicros}Z`;
}

export function canonicalizeTimestamp(value) {
  return formatTimestampUs(parseTimestampUs(value));
}

export function addOneMicrosecond(ts) {
  return formatTimestampUs(parseTimestampUs(ts) + 1n);
}

export function compareTimestamps(a, b) {
  const au = parseTimestampUs(a);
  const bu = parseTimestampUs(b);
  if (au === bu) return 0;
  return au < bu ? -1 : 1;
}

export function compareKey(a, b) {
  const t = compareTimestamps(a.updated_at, b.updated_at);
  if (t !== 0) return t;
  return compareUtf8(a.id, b.id);
}

// Compact synchronous SHA-256 (FIPS 180-4) over UTF-8 text.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function hashLedgerText(text) {
  const input = utf8Encoder.encode(String(text));
  const bitLen = input.length * 8;
  const paddedLen = Math.ceil((input.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

export function validateAttachmentList(value) {
  if (!Array.isArray(value)) {
    throw new SyncError("invalid_data", "Task attachments must be a list.");
  }
  if (value.length > MAX_ATTACHMENTS_PER_TASK) {
    throw new SyncError(
      "invalid_data",
      `Task exceeds ${MAX_ATTACHMENTS_PER_TASK} attachments.`,
    );
  }
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (!isPlainObject(item)) {
      throw new SyncError("invalid_data", "Attachment entry must be an object.");
    }
    try {
      assertSafeKeys(item);
    } catch {
      throw new SyncError("invalid_data", "Attachment contains an unsafe key.");
    }
    if (typeof item.id !== "string" || !item.id.trim() || seen.has(item.id)) {
      throw new SyncError("invalid_data", "Attachment ID must be unique non-empty text.");
    }
    if (typeof item.type !== "string" || !ALLOWED_ATTACHMENT_TYPES.has(item.type)) {
      throw new SyncError("invalid_data", "Attachment has unsupported MIME type.");
    }
    if (
      !Number.isInteger(item.width) ||
      item.width <= 0 ||
      !Number.isInteger(item.height) ||
      item.height <= 0
    ) {
      throw new SyncError("invalid_data", "Attachment dimensions must be positive integers.");
    }
    if (!Number.isInteger(item.size) || item.size < 0) {
      throw new SyncError("invalid_data", "Attachment size must be a non-negative integer.");
    }
    if (typeof item.name !== "string" || item.name.length > 120) {
      throw new SyncError("invalid_data", "Attachment name must be text up to 120 chars.");
    }
    if (
      typeof item.createdAt !== "string" ||
      (item.createdAt !== "" && !Number.isFinite(Date.parse(item.createdAt)))
    ) {
      throw new SyncError("invalid_data", "Attachment createdAt must be valid text.");
    }
    seen.add(item.id);
    out.push({
      id: item.id,
      type: item.type,
      width: item.width,
      height: item.height,
      size: item.size,
      name: item.name,
      createdAt: item.createdAt,
    });
  }
  return out;
}

export function validateProjectWrite(row, { requireUserId = true } = {}) {
  if (!isPlainObject(row)) {
    throw new SyncError("invalid_data", "Project row must be an object.");
  }
  try {
    assertSafeKeys(row);
  } catch {
    throw new SyncError("invalid_data", "Project row contains an unsafe key.");
  }
  if (requireUserId && (typeof row.user_id !== "string" || !row.user_id.trim())) {
    throw new SyncError("invalid_data", "Project row missing user_id.");
  }
  if (typeof row.id !== "string" || !row.id.trim()) {
    throw new SyncError("invalid_data", "Project row missing valid id.");
  }
  if (typeof row.name !== "string" || !row.name.trim()) {
    throw new SyncError("invalid_data", "Project row missing valid name.");
  }
  if (!Number.isInteger(row.position) || row.position < 0) {
    throw new SyncError("invalid_data", "Project position must be a non-negative integer.");
  }
  if (typeof row.deleted !== "boolean") {
    throw new SyncError("invalid_data", "Project deleted flag must be boolean.");
  }
  const normalized = {
    id: row.id,
    name: row.name,
    position: row.position,
    deleted: row.deleted,
  };
  if (requireUserId) normalized.user_id = row.user_id;
  return normalized;
}

export function validateTaskWrite(row, { requireUserId = true } = {}) {
  if (!isPlainObject(row)) {
    throw new SyncError("invalid_data", "Task row must be an object.");
  }
  try {
    assertSafeKeys(row);
  } catch {
    throw new SyncError("invalid_data", "Task row contains an unsafe key.");
  }
  if (requireUserId && (typeof row.user_id !== "string" || !row.user_id.trim())) {
    throw new SyncError("invalid_data", "Task row missing user_id.");
  }
  if (typeof row.id !== "string" || !row.id.trim()) {
    throw new SyncError("invalid_data", "Task row missing valid id.");
  }
  if (typeof row.project_id !== "string" || !row.project_id.trim()) {
    throw new SyncError("invalid_data", "Task row missing valid project_id.");
  }
  if (typeof row.title !== "string" || !row.title.trim()) {
    throw new SyncError("invalid_data", "Task row missing valid title.");
  }
  if (typeof row.description !== "string") {
    throw new SyncError("invalid_data", "Task description must be text.");
  }
  if (typeof row.due_date !== "string") {
    throw new SyncError("invalid_data", "Task due_date must be text.");
  }
  if (typeof row.priority !== "string" || !ALLOWED_PRIORITIES.has(row.priority)) {
    throw new SyncError("invalid_data", "Task priority must be low, medium, or high.");
  }
  if (typeof row.completed !== "boolean") {
    throw new SyncError("invalid_data", "Task completed flag must be boolean.");
  }
  if (typeof row.created_at !== "string") {
    throw new SyncError("invalid_data", "Task created_at must be text.");
  }
  if (!Number.isInteger(row.position) || row.position < 0) {
    throw new SyncError("invalid_data", "Task position must be a non-negative integer.");
  }
  if (typeof row.deleted !== "boolean") {
    throw new SyncError("invalid_data", "Task deleted flag must be boolean.");
  }
  const attachments = validateAttachmentList(row.attachments ?? []);
  const normalized = {
    id: row.id,
    project_id: row.project_id,
    title: row.title,
    description: row.description,
    due_date: row.due_date,
    priority: row.priority,
    completed: row.completed,
    created_at: row.created_at,
    attachments,
    position: row.position,
    deleted: row.deleted,
  };
  if (requireUserId) normalized.user_id = row.user_id;
  return normalized;
}

export function validateRemoteRow(table, row, expectedUserId) {
  if (table !== "projects" && table !== "tasks") {
    throw new SyncError("invalid_data", `Unknown table: ${table}`);
  }
  const base =
    table === "projects"
      ? validateProjectWrite(row, { requireUserId: true })
      : validateTaskWrite(row, { requireUserId: true });
  if (expectedUserId && base.user_id !== expectedUserId) {
    throw new SyncError("access_denied", "Received row belonging to another account.");
  }
  const updated_at = canonicalizeTimestamp(row.updated_at);
  return { ...base, updated_at };
}

export function projectToWrite(project, position, { userId, deleted = false } = {}) {
  const row = {
    id: project.id,
    name: project.name,
    position,
    deleted: Boolean(deleted),
  };
  if (userId !== undefined) row.user_id = userId;
  return row;
}

export function taskToWrite(task, projectId, position, { userId, deleted = false } = {}) {
  const row = {
    id: task.id,
    project_id: projectId,
    title: task.title,
    description: task.description ?? "",
    due_date: task.dueDate ?? "",
    priority: task.priority ?? "medium",
    completed: Boolean(task.completed),
    created_at: task.createdAt ?? "",
    attachments: clone(task.attachments ?? []),
    position,
    deleted: Boolean(deleted),
  };
  if (userId !== undefined) row.user_id = userId;
  return row;
}

function attachmentsEqual(a, b) {
  const al = a || [];
  const bl = b || [];
  if (al.length !== bl.length) return false;
  for (let i = 0; i < al.length; i++) {
    const x = al[i];
    const y = bl[i];
    if (
      x.id !== y.id ||
      x.type !== y.type ||
      x.width !== y.width ||
      x.height !== y.height ||
      x.size !== y.size ||
      x.name !== y.name ||
      x.createdAt !== y.createdAt
    ) {
      return false;
    }
  }
  return true;
}

export function rowContentsEqual(table, a, b) {
  if (!a || !b) return false;
  if (Boolean(a.deleted) !== Boolean(b.deleted)) return false;
  if (table === "projects") {
    return a.id === b.id && a.name === b.name;
  }
  return (
    a.id === b.id &&
    a.project_id === b.project_id &&
    a.title === b.title &&
    (a.description ?? "") === (b.description ?? "") &&
    (a.due_date ?? "") === (b.due_date ?? "") &&
    a.priority === b.priority &&
    Boolean(a.completed) === Boolean(b.completed) &&
    (a.created_at ?? "") === (b.created_at ?? "") &&
    attachmentsEqual(a.attachments, b.attachments)
  );
}

export function rowPayloadsEqual(table, a, b) {
  return rowContentsEqual(table, a, b) && a.position === b.position;
}

export function domainProjectsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const pa = a[i];
    const pb = b[i];
    if (pa.id !== pb.id || pa.name !== pb.name) return false;
    const ta = pa.todos || [];
    const tb = pb.todos || [];
    if (ta.length !== tb.length) return false;
    for (let j = 0; j < ta.length; j++) {
      const x = ta[j];
      const y = tb[j];
      if (
        x.id !== y.id ||
        x.title !== y.title ||
        (x.description ?? "") !== (y.description ?? "") ||
        (x.dueDate ?? "") !== (y.dueDate ?? "") ||
        (x.priority ?? "medium") !== (y.priority ?? "medium") ||
        Boolean(x.completed) !== Boolean(y.completed) ||
        (x.createdAt ?? "") !== (y.createdAt ?? "") ||
        !attachmentsEqual(x.attachments, y.attachments)
      ) {
        return false;
      }
    }
  }
  return true;
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// Scenario 36: Before writing imported blobs and replacing the ledger, remap any
// attachment ID that collides with different local bytes OR an ambiguous remote/pending ID.
export async function prepareImportAttachments({
  projects,
  files = {},
  attachmentStore,
  isAmbiguousAttachmentId = null,
  generateId = () => crypto.randomUUID(),
} = {}) {
  const nextProjects = clone(projects);
  const nextFiles = {};
  const remapped = new Map();
  const reused = new Set();

  for (const [fileId, entry] of Object.entries(files)) {
    let mustRemap = false;
    let identicalLocal = false;
    if (attachmentStore) {
      const existing = await attachmentStore.get(fileId);
      if (existing) {
        const existingBytes = new Uint8Array(await existing.arrayBuffer());
        const sameType = !existing.type || existing.type === entry.type;
        if (sameType && bytesEqual(existingBytes, entry.bytes)) {
          identicalLocal = true;
        } else {
          mustRemap = true;
        }
      } else if (isAmbiguousAttachmentId?.(fileId)) {
        mustRemap = true;
      }
    } else if (isAmbiguousAttachmentId?.(fileId)) {
      mustRemap = true;
    }

    if (mustRemap) {
      const freshId = generateId();
      remapped.set(fileId, freshId);
      nextFiles[freshId] = entry;
    } else {
      if (identicalLocal) reused.add(fileId);
      nextFiles[fileId] = entry;
    }
  }

  if (remapped.size > 0) {
    for (const project of nextProjects) {
      for (const todo of project.todos || []) {
        for (const att of todo.attachments || []) {
          if (remapped.has(att.id)) {
            att.id = remapped.get(att.id);
          }
        }
      }
    }
  }

  return { projects: nextProjects, files: nextFiles, remapped, reused };
}

function createEmptyOutbox() {
  return {
    version: 1,
    owner: null,
    entries: [],
    pendingUploads: [],
  };
}

function parseOutboxRaw(raw) {
  if (raw === null || raw === undefined) {
    return { outbox: createEmptyOutbox(), raw: null, corrupt: false };
  }
  try {
    const parsed = JSON.parse(raw);
    assertSafeKeys(parsed);
    if (!isPlainObject(parsed) || parsed.version !== 1) {
      return { outbox: null, raw, corrupt: true };
    }
    if (parsed.owner !== null && (typeof parsed.owner !== "string" || !parsed.owner.trim())) {
      return { outbox: null, raw, corrupt: true };
    }
    if (!Array.isArray(parsed.entries) || !Array.isArray(parsed.pendingUploads)) {
      return { outbox: null, raw, corrupt: true };
    }
    const entries = [];
    for (const entry of parsed.entries) {
      if (
        !isPlainObject(entry) ||
        (entry.table !== "projects" && entry.table !== "tasks") ||
        typeof entry.id !== "string" ||
        !entry.id.trim() ||
        typeof entry.rev !== "string" ||
        !entry.rev.trim()
      ) {
        return { outbox: null, raw, corrupt: true };
      }
      const normalized = {
        table: entry.table,
        id: entry.id,
        rev: entry.rev,
      };
      if (entry.tombstone !== undefined) {
        const validated =
          entry.table === "projects"
            ? validateProjectWrite(entry.tombstone, { requireUserId: false })
            : validateTaskWrite(entry.tombstone, { requireUserId: false });
        normalized.tombstone = { ...validated, deleted: true };
      }
      entries.push(normalized);
    }
    const pendingUploads = [];
    const seenUploads = new Set();
    for (const id of parsed.pendingUploads) {
      if (typeof id !== "string" || !id.trim()) {
        return { outbox: null, raw, corrupt: true };
      }
      if (!seenUploads.has(id)) {
        seenUploads.add(id);
        pendingUploads.push(id);
      }
    }
    return {
      outbox: {
        version: 1,
        owner: parsed.owner,
        entries,
        pendingUploads,
      },
      raw,
      corrupt: false,
    };
  } catch {
    return { outbox: null, raw, corrupt: true };
  }
}

export function readOutbox(storage) {
  let raw = null;
  try {
    const target = storage ?? globalThis.localStorage;
    raw = target.getItem(OUTBOX_KEY);
  } catch {
    return { outbox: null, raw: null, corrupt: true };
  }
  return parseOutboxRaw(raw);
}

function writeOutbox(storage, outbox) {
  try {
    (storage ?? globalThis.localStorage).setItem(OUTBOX_KEY, JSON.stringify(outbox));
    return true;
  } catch {
    return false;
  }
}

// Safe helper usable by startup GC even when signed out.
// Returns Set<string> of protected attachment IDs, or null if outbox is corrupt/unreadable.
export function readOutboxProtectedAttachmentIds(storage) {
  let raw = null;
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target || typeof target.getItem !== "function") return new Set();
    raw = target.getItem(OUTBOX_KEY);
  } catch {
    return null;
  }
  if (raw === null || raw === undefined) return new Set();
  const parsed = parseOutboxRaw(raw);
  if (parsed.corrupt || !parsed.outbox) return null;
  const ids = new Set();
  for (const id of parsed.outbox.pendingUploads) ids.add(id);
  for (const entry of parsed.outbox.entries) {
    if (entry.table === "tasks" && entry.tombstone?.attachments) {
      for (const att of entry.tombstone.attachments) {
        if (att?.id) ids.add(att.id);
      }
    }
  }
  return ids;
}

function createEmptySyncState(userId) {
  return {
    version: 1,
    userId,
    linked: false,
    cursors: { projects: null, tasks: null },
    lastSyncedAt: null,
    lastFullReconcileAt: null,
    knownProjects: new Map(),
    knownTasks: new Map(),
    positions: { projects: new Map(), tasks: new Map() },
    placeholderDefaultId: null,
  };
}

function serializeSyncState(state) {
  return JSON.stringify({
    version: 1,
    userId: state.userId,
    linked: Boolean(state.linked),
    cursors: {
      projects: state.cursors.projects,
      tasks: state.cursors.tasks,
    },
    lastSyncedAt: state.lastSyncedAt ?? null,
    lastFullReconcileAt: state.lastFullReconcileAt ?? null,
    knownProjects: [...state.knownProjects.values()],
    knownTasks: [...state.knownTasks.values()],
    positions: {
      projects: [...state.positions.projects.entries()],
      tasks: [...state.positions.tasks.entries()],
    },
    placeholderDefaultId: state.placeholderDefaultId ?? null,
  });
}

function readSyncState(storage, userId) {
  const key = `${STATE_KEY_PREFIX}${userId}`;
  let raw = null;
  try {
    raw = (storage ?? globalThis.localStorage).getItem(key);
  } catch {
    return { state: null, raw: null, corrupt: true };
  }
  if (raw === null || raw === undefined) {
    return { state: createEmptySyncState(userId), raw: null, corrupt: false };
  }
  try {
    const parsed = JSON.parse(raw);
    assertSafeKeys(parsed);
    if (
      !isPlainObject(parsed) ||
      parsed.version !== 1 ||
      parsed.userId !== userId ||
      typeof parsed.linked !== "boolean" ||
      !isPlainObject(parsed.cursors)
    ) {
      return { state: null, raw, corrupt: true };
    }
    const validateCursor = (c) => {
      if (c === null || c === undefined) return null;
      if (
        !isPlainObject(c) ||
        typeof c.updated_at !== "string" ||
        typeof c.id !== "string"
      ) {
        throw new Error("bad cursor");
      }
      return { updated_at: canonicalizeTimestamp(c.updated_at), id: c.id };
    };
    const knownProjects = new Map();
    if (!Array.isArray(parsed.knownProjects)) throw new Error("bad knownProjects");
    for (const row of parsed.knownProjects) {
      const valid = validateRemoteRow("projects", row, userId);
      knownProjects.set(valid.id, valid);
    }
    const knownTasks = new Map();
    if (!Array.isArray(parsed.knownTasks)) throw new Error("bad knownTasks");
    for (const row of parsed.knownTasks) {
      const valid = validateRemoteRow("tasks", row, userId);
      knownTasks.set(valid.id, valid);
    }
    const posProjects = new Map();
    const posTasks = new Map();
    if (isPlainObject(parsed.positions)) {
      for (const [k, v] of parsed.positions.projects || []) {
        if (typeof k === "string" && Number.isInteger(v) && v >= 0) {
          posProjects.set(k, v);
        }
      }
      for (const [k, v] of parsed.positions.tasks || []) {
        if (typeof k === "string" && Number.isInteger(v) && v >= 0) {
          posTasks.set(k, v);
        }
      }
    }
    return {
      state: {
        version: 1,
        userId,
        linked: parsed.linked,
        cursors: {
          projects: validateCursor(parsed.cursors.projects),
          tasks: validateCursor(parsed.cursors.tasks),
        },
        lastSyncedAt:
          typeof parsed.lastSyncedAt === "string" ? parsed.lastSyncedAt : null,
        lastFullReconcileAt:
          typeof parsed.lastFullReconcileAt === "number" &&
          Number.isFinite(parsed.lastFullReconcileAt)
            ? parsed.lastFullReconcileAt
            : null,
        knownProjects,
        knownTasks,
        positions: { projects: posProjects, tasks: posTasks },
        placeholderDefaultId:
          typeof parsed.placeholderDefaultId === "string"
            ? parsed.placeholderDefaultId
            : null,
      },
      raw,
      corrupt: false,
    };
  } catch {
    return { state: null, raw, corrupt: true };
  }
}

function writeSyncState(storage, state) {
  const key = `${STATE_KEY_PREFIX}${state.userId}`;
  try {
    (storage ?? globalThis.localStorage).setItem(key, serializeSyncState(state));
    return true;
  } catch {
    return false;
  }
}

function readLedgerHash(storage) {
  try {
    const raw = (storage ?? globalThis.localStorage).getItem(LEDGER_HASH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    assertSafeKeys(parsed);
    if (!isPlainObject(parsed) || typeof parsed.hash !== "string") return null;
    return {
      hash: parsed.hash,
      owner: typeof parsed.owner === "string" ? parsed.owner : null,
    };
  } catch {
    return null;
  }
}

function writeLedgerHash(storage, hash, owner) {
  try {
    (storage ?? globalThis.localStorage).setItem(
      LEDGER_HASH_KEY,
      JSON.stringify({ hash, owner: owner ?? null }),
    );
    return true;
  } catch {
    return false;
  }
}

function ledgerMatchesRecordedHash(storage, rawLedger, expectedOwner) {
  if (typeof rawLedger !== "string") return true;
  const recorded = readLedgerHash(storage);
  if (!recorded) return false;
  if (expectedOwner && recorded.owner !== expectedOwner) return false;
  return recorded.hash === hashLedgerText(rawLedger);
}

export function createBrowserScheduler({
  win = globalThis.window,
  doc = globalThis.document,
  nav = globalThis.navigator,
} = {}) {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    isOnline: () => (nav && typeof nav.onLine === "boolean" ? nav.onLine : true),
    isVisible: () =>
      doc && typeof doc.visibilityState === "string"
        ? doc.visibilityState !== "hidden"
        : true,
    on(event, fn) {
      if (event === "visibilitychange") {
        if (!doc?.addEventListener) return () => {};
        doc.addEventListener(event, fn);
        return () => doc.removeEventListener(event, fn);
      }
      if (!win?.addEventListener) return () => {};
      win.addEventListener(event, fn);
      return () => win.removeEventListener(event, fn);
    },
  };
}

function classifyError(err) {
  if (!err) return { code: "transient", reason: "Sync failed." };
  if (err.code === "offline") return { code: "offline", reason: err.message || "Offline" };
  if (err.code === "access_denied") {
    return { code: "access_denied", reason: err.message || "Access denied." };
  }
  if (err.code === "invalid_data") {
    return { code: "invalid_data", reason: err.message || "Received invalid sync data." };
  }
  if (err.code === "missing_blob") {
    return { code: "missing_blob", reason: err.message || "Image missing on this device" };
  }
  if (
    err.code === "quota" ||
    err.name === "QuotaExceededError" ||
    err.code === 22 ||
    err.code === 1014
  ) {
    return { code: "quota", reason: err.message || "Storage quota exceeded." };
  }
  if (err.code === "storage") {
    return { code: "storage", reason: err.message || "Could not save sync progress" };
  }
  return { code: "transient", reason: err.message || "Sync temporarily unavailable." };
}

function uniqueCopyProjectName(baseName, existingNamesLower) {
  const first = `${baseName} (this device)`;
  if (!existingNamesLower.has(first.trim().toLocaleLowerCase())) {
    existingNamesLower.add(first.trim().toLocaleLowerCase());
    return first;
  }
  let n = 2;
  while (true) {
    const candidate = `${baseName} (this device ${n})`;
    const key = candidate.trim().toLocaleLowerCase();
    if (!existingNamesLower.has(key)) {
      existingNamesLower.add(key);
      return candidate;
    }
    n += 1;
  }
}

function buildCanonicalProjection({
  knownProjects,
  knownTasks,
  outboxEntries,
  localProjects,
  positions,
  placeholderDefaultId,
  generateId,
  userId,
}) {
  // Index local live projects & tasks for materializing pending outbox overlays.
  const localProjMap = new Map();
  const localTaskMap = new Map();
  for (let pi = 0; pi < localProjects.length; pi++) {
    const p = localProjects[pi];
    localProjMap.set(p.id, { project: p, index: pi });
    for (let ti = 0; ti < (p.todos || []).length; ti++) {
      const t = p.todos[ti];
      localTaskMap.set(t.id, { task: t, projectId: p.id, index: ti });
    }
  }

  // Start from server known rows.
  const projMap = new Map();
  for (const [id, row] of knownProjects.entries()) {
    projMap.set(id, clone(row));
  }
  const taskMap = new Map();
  for (const [id, row] of knownTasks.entries()) {
    taskMap.set(id, clone(row));
  }

  // Overlay pending local outbox intents so unsent local edits mask server rows.
  for (const entry of outboxEntries) {
    if (entry.table === "projects") {
      const live = localProjMap.get(entry.id);
      if (live) {
        const pos = positions.projects.has(entry.id)
          ? positions.projects.get(entry.id)
          : live.index;
        projMap.set(
          entry.id,
          projectToWrite(live.project, pos, { userId, deleted: false }),
        );
      } else if (entry.tombstone) {
        projMap.set(entry.id, { ...clone(entry.tombstone), user_id: userId, deleted: true });
      }
    } else if (entry.table === "tasks") {
      const live = localTaskMap.get(entry.id);
      if (live) {
        const pos = positions.tasks.has(entry.id)
          ? positions.tasks.get(entry.id)
          : live.index;
        taskMap.set(
          entry.id,
          taskToWrite(live.task, live.projectId, pos, { userId, deleted: false }),
        );
      } else if (entry.tombstone) {
        taskMap.set(entry.id, { ...clone(entry.tombstone), user_id: userId, deleted: true });
      }
    }
  }

  // Find live tasks whose parent project is missing or tombstoned.
  const orphanParentIds = new Set();
  for (const task of taskMap.values()) {
    if (task.deleted) continue;
    const parent = projMap.get(task.project_id);
    if (!parent || parent.deleted) {
      orphanParentIds.add(task.project_id);
    }
  }

  return { projMap, taskMap, orphanParentIds, localProjMap, localTaskMap };
}

function materializeProjectedLedger({
  projMap,
  taskMap,
  restoredParentIds = new Set(),
  localProjects,
  placeholderDefaultId,
  generateId,
}) {
  // Chief decision #2: restore deleted/missing parents for live children.
  let maxProjPos = -1;
  for (const p of projMap.values()) {
    if (!p.deleted && p.position > maxProjPos) maxProjPos = p.position;
  }

  const restoredProjects = [];
  for (const parentId of restoredParentIds) {
    const existing = projMap.get(parentId);
    let restored;
    if (existing) {
      restored = { ...clone(existing), deleted: false };
    } else {
      const localMatch = localProjects.find((p) => p.id === parentId);
      maxProjPos += 1;
      restored = {
        id: parentId,
        name: localMatch?.name || "Recovered",
        position: maxProjPos,
        deleted: false,
      };
    }
    projMap.set(parentId, restored);
    restoredProjects.push(restored);
  }

  // Validate no cross-kind ID collisions and no duplicate attachment IDs across live rows.
  const liveProjects = [...projMap.values()].filter((p) => !p.deleted);
  const liveTasks = [...taskMap.values()].filter((t) => !t.deleted);

  const usedIds = new Set();
  for (const p of liveProjects) {
    if (usedIds.has(p.id)) {
      throw new SyncError("invalid_data", "Duplicate project ID in projection.");
    }
    usedIds.add(p.id);
  }
  const usedAttachmentIds = new Set();
  for (const t of liveTasks) {
    if (usedIds.has(t.id)) {
      throw new SyncError("invalid_data", "Cross-kind or duplicate task ID in projection.");
    }
    usedIds.add(t.id);
    for (const att of t.attachments || []) {
      if (usedAttachmentIds.has(att.id)) {
        throw new SyncError("invalid_data", "Duplicate attachment ID across live tasks.");
      }
      usedAttachmentIds.add(att.id);
    }
  }

  liveProjects.sort((a, b) => a.position - b.position || compareUtf8(a.id, b.id));

  const tasksByProject = new Map();
  for (const p of liveProjects) tasksByProject.set(p.id, []);
  for (const t of liveTasks) {
    const bucket = tasksByProject.get(t.project_id);
    if (!bucket) {
      throw new SyncError("invalid_data", "Task references missing parent project.");
    }
    bucket.push(t);
  }

  const nextPositions = {
    projects: new Map(),
    tasks: new Map(),
  };

  let nextPlaceholderId = null;
  let projectedProjects;
  if (liveProjects.length === 0) {
    // Legitimately empty remote projection: keep/create one local placeholder Default
    // excluded from outgoing rows until a user edit needs it.
    const existingPlaceholder =
      placeholderDefaultId &&
      localProjects.length === 1 &&
      localProjects[0].id === placeholderDefaultId &&
      localProjects[0].todos.length === 0
        ? clone(localProjects[0])
        : { id: generateId(), name: "Default", todos: [] };
    nextPlaceholderId = existingPlaceholder.id;
    projectedProjects = [existingPlaceholder];
  } else {
    projectedProjects = liveProjects.map((p) => {
      nextPositions.projects.set(p.id, p.position);
      const bucket = tasksByProject.get(p.id);
      bucket.sort((a, b) => a.position - b.position || compareUtf8(a.id, b.id));
      const todos = bucket.map((t) => {
        nextPositions.tasks.set(t.id, t.position);
        return {
          id: t.id,
          title: t.title,
          description: t.description,
          dueDate: t.due_date,
          priority: t.priority,
          completed: t.completed,
          createdAt: t.created_at,
          attachments: clone(t.attachments),
        };
      });
      return { id: p.id, name: p.name, todos };
    });
  }

  // Final validation through storage.js normalizer.
  try {
    normalizeProjects(projectedProjects);
  } catch (err) {
    throw new SyncError("invalid_data", err.message, err);
  }

  return {
    projects: projectedProjects,
    positions: nextPositions,
    placeholderDefaultId: nextPlaceholderId,
    restoredProjects,
  };
}

export function createSyncEngine({
  storage = globalThis.localStorage,
  store,
  attachments,
  scheduler: injectedScheduler = null,
  locks = globalThis.navigator?.locks ?? null,
  now = null,
  pageSize = PULL_PAGE_SIZE,
  pushBatchSize = PUSH_BATCH_SIZE,
  debounceMs = SYNC_DEBOUNCE_MS,
  pollIntervalMs = SYNC_POLL_INTERVAL_MS,
  fullReconcileIntervalMs = FULL_RECONCILE_INTERVAL_MS,
  pullOverlapMs = PULL_OVERLAP_MS,
  backoffBaseMs = BACKOFF_BASE_MS,
  backoffMaxMs = BACKOFF_MAX_MS,
  isBlocked = () => false,
  isConflicted = () => false,
  isDirty = () => false,
  getProtectedAttachmentIds = () => new Set(),
  onApplied = () => {},
  onAccountSwitch = () => {},
  onConflict = () => {},
  onMergeNeeded = null,
  generateId = () => crypto.randomUUID(),
} = {}) {
  const scheduler =
    injectedScheduler ??
    createBrowserScheduler({
      win: globalThis.window,
      doc: globalThis.document,
      nav: globalThis.navigator,
    });
  const nowMs = () =>
    typeof now === "function"
      ? now() instanceof Date
        ? now().getTime()
        : Number(now())
      : scheduler.now();

  let generation = 0;
  let activeSession = null; // { userId, remote, generation }
  let isLeader = false;
  let leaderRelease = null;
  let leaderAbort = null;
  let leaderLockDone = Promise.resolve();
  let unsubscribeRemote = null;
  let destroyed = false;

  function tryGetItem(key) {
    try {
      return { ok: true, value: storage?.getItem?.(key) ?? null };
    } catch {
      return { ok: false, value: null };
    }
  }

  function restoreStorageKey(key, prevRaw) {
    try {
      if (prevRaw === null) storage.removeItem?.(key);
      else storage.setItem(key, prevRaw);
    } catch {}
  }

  // R2-B-02: Track the exact raw todo-projects value last loaded or written by this tab.
  let lastObservedLedgerRaw = tryGetItem(STORAGE_KEY).value;

  // Untouched bootstrap tracking: true only if storage started with no saved
  // todo-projects and zero local mutations have succeeded.
  let untouchedDefaultId = (() => {
    try {
      const raw = storage?.getItem?.(STORAGE_KEY);
      if (
        raw === null &&
        store &&
        store.initialFallbackId &&
        store.projects.length === 1 &&
        store.projects[0].id === store.initialFallbackId &&
        store.projects[0].name === "Default" &&
        store.projects[0].todos.length === 0
      ) {
        return store.initialFallbackId;
      }
    } catch {}
    return null;
  })();

  let activePass = null; // { session, promise }
  let rerunRequested = false;
  let rerunFull = false;
  let suppressingSelfHints = false;
  let hadAmbiguousPush = false;

  let debounceTimer = null;
  let pollTimer = null;
  let retryTimer = null;
  let backoffAttempt = 0;
  let retryAt = null;

  let pendingMerge = null;
  const inFlightUploads = new Set();
  const inFlightDownloads = new Map(); // `${gen}:${attId}` -> Promise<Blob|null>

  const statusListeners = new Set();
  const mergeListeners = new Set();
  if (typeof onMergeNeeded === "function") mergeListeners.add(onMergeNeeded);

  const schedulerUnsubs = [];

  let currentStatus = Object.freeze({
    phase: "idle",
    waiting: 0,
    reason: null,
    lastSyncedAt: null,
  });

  function readSafeOutboxWaiting(owner) {
    const { outbox, corrupt } = readOutbox(storage);
    if (corrupt || !outbox) return 0;
    if (owner && outbox.owner !== owner) return 0;
    return outbox.entries.length;
  }

  function mirrorStatus(status) {
    if (!activeSession || !isLeader) return;
    try {
      storage.setItem(
        STATUS_KEY,
        JSON.stringify({
          owner: activeSession.userId,
          phase: status.phase,
          waiting: status.waiting,
          reason: status.reason,
          lastSyncedAt: status.lastSyncedAt,
          updatedAt: nowMs(),
        }),
      );
    } catch {}
  }

  function setStatus(next, { mirror = true } = {}) {
    const frozen = Object.freeze({
      phase: next.phase,
      waiting: next.waiting,
      reason: next.reason ?? null,
      lastSyncedAt: next.lastSyncedAt ?? null,
    });
    const changed =
      frozen.phase !== currentStatus.phase ||
      frozen.waiting !== currentStatus.waiting ||
      frozen.reason !== currentStatus.reason ||
      frozen.lastSyncedAt !== currentStatus.lastSyncedAt;
    currentStatus = frozen;
    if (mirror) mirrorStatus(frozen);
    if (changed) {
      for (const cb of [...statusListeners]) {
        try {
          cb(frozen);
        } catch {}
      }
    }
  }

  function emitMergeNeeded(payload) {
    pendingMerge = payload;
    for (const cb of [...mergeListeners]) {
      try {
        cb(payload);
      } catch {}
    }
  }

  function clearTimers() {
    if (debounceTimer !== null) {
      scheduler.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (pollTimer !== null) {
      scheduler.clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (retryTimer !== null) {
      scheduler.clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function releaseLeadership() {
    isLeader = false;
    clearTimers();
    if (unsubscribeRemote) {
      try {
        unsubscribeRemote();
      } catch {}
      unsubscribeRemote = null;
    }
    if (leaderAbort) {
      try {
        leaderAbort.abort();
      } catch {}
      leaderAbort = null;
    }
    if (leaderRelease) {
      const release = leaderRelease;
      leaderRelease = null;
      release();
    }
  }

  async function withWriteLock(fn) {
    if (locks && typeof locks.request === "function") {
      return locks.request(WRITE_LOCK_NAME, { mode: "exclusive" }, async () =>
        fn(),
      );
    }
    return fn();
  }

  function isSessionCurrent(session) {
    return (
      !destroyed &&
      activeSession !== null &&
      session !== null &&
      activeSession.generation === session.generation &&
      activeSession.generation === generation &&
      activeSession.userId === session.userId
    );
  }

  function isDeviceUntouched(outbox) {
    if (outbox.owner !== null || outbox.entries.length > 0) return false;
    if (!untouchedDefaultId) return false;
    try {
      if (storage.getItem(STORAGE_KEY) !== null) return false;
    } catch {
      return false;
    }
    return (
      store.projects.length === 1 &&
      store.projects[0].id === untouchedDefaultId &&
      store.projects[0].name === "Default" &&
      store.projects[0].todos.length === 0
    );
  }

  function getLastSyncedAtFor(userId) {
    const { state, corrupt } = readSyncState(storage, userId);
    return !corrupt && state ? state.lastSyncedAt : null;
  }

  // ---- Local commit persistence & outbox diffing ----

  function computeDiffAndUpdatePositions(before, after, state) {
    const positions = state
      ? state.positions
      : { projects: new Map(), tasks: new Map() };
    const placeholderId = state?.placeholderDefaultId ?? null;
    let nextPlaceholderId = placeholderId;

    const beforeProj = new Map();
    const beforeTask = new Map();
    for (let pi = 0; pi < before.length; pi++) {
      const p = before[pi];
      beforeProj.set(p.id, { project: p, index: pi });
      for (let ti = 0; ti < (p.todos || []).length; ti++) {
        const t = p.todos[ti];
        beforeTask.set(t.id, { task: t, projectId: p.id, index: ti });
      }
    }

    const afterProj = new Map();
    const afterTask = new Map();
    for (let pi = 0; pi < after.length; pi++) {
      const p = after[pi];
      afterProj.set(p.id, { project: p, index: pi });
      for (let ti = 0; ti < (p.todos || []).length; ti++) {
        const t = p.todos[ti];
        afterTask.set(t.id, { task: t, projectId: p.id, index: ti });
      }
    }

    const upserts = []; // { table, id }
    const deletes = []; // { table, id, tombstone }
    const upsertedProjIds = new Set();

    // Projects: additions, renames, index shifts
    let maxProjectPos = -1;
    for (let pi = 0; pi < after.length; pi++) {
      const p = after[pi];
      const prev = beforeProj.get(p.id);
      if (prev) {
        const pos = positions.projects.has(p.id)
          ? positions.projects.get(p.id)
          : prev.index;
        if (pos > maxProjectPos) maxProjectPos = pos;
      }
    }

    for (let pi = 0; pi < after.length; pi++) {
      const p = after[pi];
      const prev = beforeProj.get(p.id);
      if (!prev) {
        const assignedPos =
          pi === after.length - 1 && maxProjectPos >= pi
            ? maxProjectPos + 1
            : pi;
        positions.projects.set(p.id, assignedPos);
        if (assignedPos > maxProjectPos) maxProjectPos = assignedPos;
        upserts.push({ table: "projects", id: p.id });
        upsertedProjIds.add(p.id);
      } else if (prev.index !== pi) {
        positions.projects.set(p.id, pi);
        upserts.push({ table: "projects", id: p.id });
        upsertedProjIds.add(p.id);
      } else {
        if (!positions.projects.has(p.id)) {
          positions.projects.set(p.id, pi);
        }
        if (p.name !== prev.project.name) {
          upserts.push({ table: "projects", id: p.id });
          upsertedProjIds.add(p.id);
          if (p.id === nextPlaceholderId) nextPlaceholderId = null;
        }
      }
    }

    // Deleted projects
    for (const [id, prev] of beforeProj.entries()) {
      if (!afterProj.has(id)) {
        if (id === placeholderId) {
          nextPlaceholderId = null;
          continue;
        }
        const prevPos = positions.projects.has(id)
          ? positions.projects.get(id)
          : prev.index;
        deletes.push({
          table: "projects",
          id,
          tombstone: projectToWrite(prev.project, prevPos, { deleted: true }),
        });
      }
    }

    // Tasks: additions, moves, edits, index shifts
    for (let pi = 0; pi < after.length; pi++) {
      const p = after[pi];
      const todos = p.todos || [];
      let maxTaskPos = -1;
      for (let ti = 0; ti < todos.length; ti++) {
        const t = todos[ti];
        const prev = beforeTask.get(t.id);
        if (prev && prev.projectId === p.id) {
          const pos = positions.tasks.has(t.id)
            ? positions.tasks.get(t.id)
            : prev.index;
          if (pos > maxTaskPos) maxTaskPos = pos;
        }
      }

      for (let ti = 0; ti < todos.length; ti++) {
        const t = todos[ti];
        const prev = beforeTask.get(t.id);
        const isNewHere = !prev || prev.projectId !== p.id;
        if (isNewHere) {
          const assignedPos =
            ti === todos.length - 1 && maxTaskPos >= ti ? maxTaskPos + 1 : ti;
          positions.tasks.set(t.id, assignedPos);
          if (assignedPos > maxTaskPos) maxTaskPos = assignedPos;
          upserts.push({ table: "tasks", id: t.id });
          if (p.id === nextPlaceholderId) {
            nextPlaceholderId = null;
            if (!upsertedProjIds.has(p.id)) {
              upserts.push({ table: "projects", id: p.id });
              upsertedProjIds.add(p.id);
            }
          }
        } else if (prev.index !== ti) {
          positions.tasks.set(t.id, ti);
          upserts.push({ table: "tasks", id: t.id });
        } else {
          if (!positions.tasks.has(t.id)) {
            positions.tasks.set(t.id, ti);
          }
          const prevWrite = taskToWrite(prev.task, prev.projectId, 0);
          const nextWrite = taskToWrite(t, p.id, 0);
          if (!rowContentsEqual("tasks", prevWrite, nextWrite)) {
            upserts.push({ table: "tasks", id: t.id });
          }
        }
      }
    }

    // Deleted tasks (including children of deleted projects!)
    for (const [id, prev] of beforeTask.entries()) {
      if (!afterTask.has(id)) {
        const prevPos = positions.tasks.has(id)
          ? positions.tasks.get(id)
          : prev.index;
        deletes.push({
          table: "tasks",
          id,
          tombstone: taskToWrite(prev.task, prev.projectId, prevPos, {
            deleted: true,
          }),
        });
      }
    }

    if (state) state.placeholderDefaultId = nextPlaceholderId;
    return { upserts, deletes };
  }

  function mergeOutboxChanges(outbox, { upserts, deletes }, afterProjects) {
    const byKey = new Map();
    for (const entry of outbox.entries) {
      byKey.set(`${entry.table}:${entry.id}`, entry);
    }

    for (const item of upserts) {
      byKey.set(`${item.table}:${item.id}`, {
        table: item.table,
        id: item.id,
        rev: generateId(),
      });
    }
    for (const item of deletes) {
      byKey.set(`${item.table}:${item.id}`, {
        table: item.table,
        id: item.id,
        rev: generateId(),
        tombstone: item.tombstone,
      });
    }

    outbox.entries = [...byKey.values()];

    // Pin attachment IDs referenced by any live upserted task right away so startup GC
    // protects them across reload before push even starts.
    const upsertedTaskIds = new Set(
      upserts.filter((u) => u.table === "tasks").map((u) => u.id),
    );
    if (upsertedTaskIds.size > 0) {
      const pinned = new Set(outbox.pendingUploads);
      for (const p of afterProjects) {
        for (const t of p.todos || []) {
          if (!upsertedTaskIds.has(t.id)) continue;
          for (const att of t.attachments || []) {
            if (att?.id) pinned.add(att.id);
          }
        }
      }
      outbox.pendingUploads = [...pinned];
    }
  }

  function isUnmodifiedPlaceholderProject(state, localProjects, project) {
    return (
      Boolean(state?.placeholderDefaultId) &&
      project.id === state.placeholderDefaultId &&
      localProjects.length === 1 &&
      project.name === "Default" &&
      (project.todos || []).length === 0
    );
  }

  // B-O-02: Reconcile any unqueued live local rows against known server rows + outbox.
  // Queues every local row missing from or differing from known rows as an upsert.
  // Data beats delete: never infer a delete from a missing local row.
  function reconcileUnqueuedLocalRows(state, outbox, localProjects) {
    if (!state || !outbox || !Array.isArray(localProjects)) {
      return { outboxChanged: false, stateChanged: false, queuedCount: 0 };
    }
    const existingByKey = new Map(
      outbox.entries.map((entry) => [`${entry.table}:${entry.id}`, entry]),
    );
    const pinned = new Set(outbox.pendingUploads);
    let outboxChanged = false;
    let stateChanged = false;
    let queuedCount = 0;

    let maxProjPos = -1;
    for (const p of state.knownProjects.values()) {
      if (!p.deleted && p.position > maxProjPos) maxProjPos = p.position;
    }
    for (const pos of state.positions.projects.values()) {
      if (pos > maxProjPos) maxProjPos = pos;
    }

    // Detect inverted sibling order among known live projects (while preserving sparse/tied positions).
    let projectOrderInverted = false;
    let prevProjKey = null;
    for (const p of localProjects) {
      const known = state.knownProjects.get(p.id);
      if (!known || known.deleted) continue;
      const existing = existingByKey.get(`projects:${p.id}`);
      if (existing && existing.tombstone === undefined) continue;
      const pos = state.positions.projects.has(p.id)
        ? state.positions.projects.get(p.id)
        : known.position;
      if (
        prevProjKey !== null &&
        (prevProjKey.pos > pos ||
          (prevProjKey.pos === pos && compareUtf8(prevProjKey.id, p.id) > 0))
      ) {
        projectOrderInverted = true;
        break;
      }
      prevProjKey = { pos, id: p.id };
    }

    for (let pi = 0; pi < localProjects.length; pi++) {
      const p = localProjects[pi];
      if (isUnmodifiedPlaceholderProject(state, localProjects, p)) continue;
      if (p.id === state.placeholderDefaultId) {
        state.placeholderDefaultId = null;
        stateChanged = true;
      }
      const known = state.knownProjects.get(p.id);
      const existing = existingByKey.get(`projects:${p.id}`);
      const localRow = projectToWrite(p, 0, { deleted: false });

      let needsUpsert = false;
      if (!known) {
        if (!state.positions.projects.has(p.id)) {
          const assignedPos =
            pi === localProjects.length - 1 && maxProjPos >= pi
              ? maxProjPos + 1
              : pi;
          state.positions.projects.set(p.id, assignedPos);
          if (assignedPos > maxProjPos) maxProjPos = assignedPos;
          stateChanged = true;
        }
        needsUpsert = true;
      } else {
        // R2-B-05: Revive a server-deleted row ONLY if local content differs from the known
        // tombstone payload (an unchanged stale copy must NOT be revived).
        const contentDiffers = !rowContentsEqual("projects", localRow, {
          ...known,
          deleted: false,
        });
        if (
          contentDiffers ||
          (!known.deleted &&
            projectOrderInverted &&
            (state.positions.projects.get(p.id) ?? known.position) !== pi)
        ) {
          if (!known.deleted && projectOrderInverted) {
            state.positions.projects.set(p.id, pi);
            stateChanged = true;
          } else if (!state.positions.projects.has(p.id)) {
            state.positions.projects.set(p.id, known.position);
            stateChanged = true;
          }
          needsUpsert = true;
        }
      }

      if (needsUpsert && (!existing || existing.tombstone !== undefined)) {
        existingByKey.set(`projects:${p.id}`, {
          table: "projects",
          id: p.id,
          rev: generateId(),
        });
        outboxChanged = true;
        queuedCount += 1;
      }

      // Tasks in this project
      const todos = p.todos || [];
      let maxTaskPos = -1;
      for (const kt of state.knownTasks.values()) {
        if (!kt.deleted && kt.project_id === p.id && kt.position > maxTaskPos) {
          maxTaskPos = kt.position;
        }
      }
      for (const t of todos) {
        if (state.positions.tasks.has(t.id)) {
          const pos = state.positions.tasks.get(t.id);
          if (pos > maxTaskPos) maxTaskPos = pos;
        }
      }

      let taskOrderInverted = false;
      let prevTaskKey = null;
      for (const t of todos) {
        const knownT = state.knownTasks.get(t.id);
        if (!knownT || knownT.deleted || knownT.project_id !== p.id) continue;
        const existingT = existingByKey.get(`tasks:${t.id}`);
        if (existingT && existingT.tombstone === undefined) continue;
        const pos = state.positions.tasks.has(t.id)
          ? state.positions.tasks.get(t.id)
          : knownT.position;
        if (
          prevTaskKey !== null &&
          (prevTaskKey.pos > pos ||
            (prevTaskKey.pos === pos && compareUtf8(prevTaskKey.id, t.id) > 0))
        ) {
          taskOrderInverted = true;
          break;
        }
        prevTaskKey = { pos, id: t.id };
      }

      for (let ti = 0; ti < todos.length; ti++) {
        const t = todos[ti];
        const knownT = state.knownTasks.get(t.id);
        const existingT = existingByKey.get(`tasks:${t.id}`);
        const localTaskRow = taskToWrite(t, p.id, 0, { deleted: false });

        let taskNeedsUpsert = false;
        if (!knownT) {
          if (!state.positions.tasks.has(t.id)) {
            const assignedPos =
              ti === todos.length - 1 && maxTaskPos >= ti ? maxTaskPos + 1 : ti;
            state.positions.tasks.set(t.id, assignedPos);
            if (assignedPos > maxTaskPos) maxTaskPos = assignedPos;
            stateChanged = true;
          }
          taskNeedsUpsert = true;
        } else {
          // R2-B-05: Revive a server-deleted task ONLY if local content differs from the known
          // tombstone payload (an unchanged stale copy must NOT be revived).
          const contentDiffers = !rowContentsEqual("tasks", localTaskRow, {
            ...knownT,
            deleted: false,
          });
          if (
            contentDiffers ||
            (!knownT.deleted &&
              taskOrderInverted &&
              (state.positions.tasks.get(t.id) ?? knownT.position) !== ti)
          ) {
            if (!knownT.deleted && taskOrderInverted) {
              state.positions.tasks.set(t.id, ti);
              stateChanged = true;
            } else if (knownT.project_id !== p.id) {
              const assignedPos =
                ti === todos.length - 1 && maxTaskPos >= ti ? maxTaskPos + 1 : ti;
              state.positions.tasks.set(t.id, assignedPos);
              if (assignedPos > maxTaskPos) maxTaskPos = assignedPos;
              stateChanged = true;
            } else if (!state.positions.tasks.has(t.id)) {
              state.positions.tasks.set(t.id, knownT.position);
              stateChanged = true;
            }
            taskNeedsUpsert = true;
          }
        }

        if (taskNeedsUpsert) {
          if (!existingT || existingT.tombstone !== undefined) {
            existingByKey.set(`tasks:${t.id}`, {
              table: "tasks",
              id: t.id,
              rev: generateId(),
            });
            outboxChanged = true;
            queuedCount += 1;
          }
          for (const att of t.attachments || []) {
            if (att?.id && !pinned.has(att.id)) {
              pinned.add(att.id);
              outboxChanged = true;
            }
          }
        }
      }
    }

    if (outboxChanged) {
      outbox.entries = [...existingByKey.values()];
      outbox.pendingUploads = [...pinned];
    }
    return { outboxChanged, stateChanged, queuedCount };
  }

  function countUnsyncedLocalChanges(outbox, ownerState, localProjects) {
    const keys = new Set(
      (outbox?.entries || []).map((entry) => `${entry.table}:${entry.id}`),
    );
    if (ownerState && Array.isArray(localProjects)) {
      for (const p of localProjects) {
        if (isUnmodifiedPlaceholderProject(ownerState, localProjects, p)) {
          continue;
        }
        const kp = ownerState.knownProjects.get(p.id);
        if (
          !kp ||
          !rowContentsEqual("projects", projectToWrite(p, 0, { deleted: false }), {
            ...kp,
            deleted: false,
          })
        ) {
          keys.add(`projects:${p.id}`);
        }
        for (const t of p.todos || []) {
          const kt = ownerState.knownTasks.get(t.id);
          if (
            !kt ||
            !rowContentsEqual("tasks", taskToWrite(t, p.id, 0, { deleted: false }), {
              ...kt,
              deleted: false,
            })
          ) {
            keys.add(`tasks:${t.id}`);
          }
        }
      }
    }
    return keys.size;
  }

  function persistLocalLedger(projects, meta = {}) {
    const before = meta.before ?? [];
    const after = meta.after ?? projects;
    const { outbox, raw: prevOutboxRaw, corrupt } = readOutbox(storage);

    // If outbox is corrupt, preserve corrupt outbox untouched and do NOT update ledger hash.
    if (corrupt || !outbox) {
      const saved = saveProjects(projects, storage);
      if (saved) {
        untouchedDefaultId = null;
        lastObservedLedgerRaw = JSON.stringify(projects);
      }
      return saved;
    }

    // Signed out & unlinked device: zero sync writes! Behaves identically to F004.
    if (outbox.owner === null) {
      const saved = saveProjects(projects, storage);
      if (saved) {
        untouchedDefaultId = null;
        lastObservedLedgerRaw = JSON.stringify(projects);
      }
      return saved;
    }

    // R2-B-02: Linked device — refuse to write if on-disk raw ledger diverged from
    // what this tab last loaded or wrote, routing through the existing conflict path.
    const diskRead = tryGetItem(STORAGE_KEY);
    if (!diskRead.ok) {
      return false;
    }
    if (diskRead.value !== lastObservedLedgerRaw) {
      releaseLeadership();
      try {
        onConflict();
      } catch {}
      throw new SyncError(
        "conflict",
        "This ledger changed in another tab. Export a backup, then reload before making changes.",
      );
    }

    if (!Array.isArray(projects)) return false;
    const serialized = JSON.stringify(projects);
    const nextLedgerHash = hashLedgerText(serialized);
    const prevLedgerHashRead = tryGetItem(LEDGER_HASH_KEY);
    const prevLedgerHashRaw = prevLedgerHashRead.ok ? prevLedgerHashRead.value : null;

    // Linked device (whether currently signed in or signed out keeping local data):
    // Write outbox FIRST, then ledger fingerprint (R2-B-01), then ledger.
    const stateResult = readSyncState(storage, outbox.owner);
    const syncState = !stateResult.corrupt && stateResult.state ? stateResult.state : null;
    const prevStateRaw = stateResult.raw;

    const diff = computeDiffAndUpdatePositions(before, after, syncState);
    if (diff.upserts.length === 0 && diff.deletes.length === 0) {
      if (!writeLedgerHash(storage, nextLedgerHash, outbox.owner)) {
        return false;
      }
      if (!saveProjects(projects, storage)) {
        restoreStorageKey(LEDGER_HASH_KEY, prevLedgerHashRaw);
        return false;
      }
      lastObservedLedgerRaw = serialized;
      untouchedDefaultId = null;
      return true;
    }

    mergeOutboxChanges(outbox, diff, after);

    // 1. Write outbox first
    if (!writeOutbox(storage, outbox)) {
      return false;
    }
    // 2. Write ledger fingerprint before ledger (R2-B-01)
    if (!writeLedgerHash(storage, nextLedgerHash, outbox.owner)) {
      restoreStorageKey(OUTBOX_KEY, prevOutboxRaw);
      return false;
    }
    // 3. Write ledger third
    if (!saveProjects(projects, storage)) {
      // Best-effort restore previous fingerprint & outbox so failed save leaves queue unchanged.
      restoreStorageKey(LEDGER_HASH_KEY, prevLedgerHashRaw);
      restoreStorageKey(OUTBOX_KEY, prevOutboxRaw);
      return false;
    }
    lastObservedLedgerRaw = serialized;

    // Persist updated positions / cleared placeholderDefaultId
    if (syncState) {
      if (!writeSyncState(storage, syncState)) {
        // Non-fatal for local ledger commit; leave best effort.
        try {
          if (prevStateRaw !== null) {
            storage.setItem(`${STATE_KEY_PREFIX}${outbox.owner}`, prevStateRaw);
          }
        } catch {}
      }
    }

    untouchedDefaultId = null;

    // Update status immediately and schedule debounced sync if active.
    if (activeSession && activeSession.userId === outbox.owner) {
      const waiting = outbox.entries.length;
      const lastSyncedAt = syncState?.lastSyncedAt ?? currentStatus.lastSyncedAt;
      if (!scheduler.isOnline()) {
        setStatus({ phase: "offline", waiting, reason: "Offline", lastSyncedAt });
      } else if (!pendingMerge) {
        setStatus({ phase: "syncing", waiting, reason: null, lastSyncedAt });
        if (isLeader) {
          scheduleDebouncedSync();
        }
      }
    }
    return true;
  }

  function persistSyncLedger(projects, ownerOverride = null) {
    if (!Array.isArray(projects)) return false;
    const serialized = JSON.stringify(projects);
    const hash = hashLedgerText(serialized);
    const owner = ownerOverride ?? activeSession?.userId ?? null;
    const prevAppliedRead = tryGetItem(APPLIED_KEY);
    const prevLedgerHashRead = tryGetItem(LEDGER_HASH_KEY);
    const prevAppliedRaw = prevAppliedRead.ok ? prevAppliedRead.value : null;
    const prevLedgerHashRaw = prevLedgerHashRead.ok ? prevLedgerHashRead.value : null;
    try {
      storage.setItem(APPLIED_KEY, JSON.stringify({ hash, owner }));
      storage.setItem(LEDGER_HASH_KEY, JSON.stringify({ hash, owner }));
      storage.setItem(STORAGE_KEY, serialized);
      lastObservedLedgerRaw = serialized;
      untouchedDefaultId = null;
      return true;
    } catch {
      restoreStorageKey(APPLIED_KEY, prevAppliedRaw);
      restoreStorageKey(LEDGER_HASH_KEY, prevLedgerHashRaw);
      return false;
    }
  }

  // ---- Scheduling & backoff ----

  function scheduleDebouncedSync() {
    if (!activeSession || !isLeader || pendingMerge || !scheduler.isOnline()) return;
    if (debounceTimer !== null) {
      scheduler.clearTimeout(debounceTimer);
    }
    const session = activeSession;
    debounceTimer = scheduler.setTimeout(() => {
      debounceTimer = null;
      if (!isSessionCurrent(session) || !isLeader || pendingMerge) return;
      if (retryAt !== null && nowMs() < retryAt) return;
      triggerPass({ full: false });
    }, debounceMs);
  }

  function schedulePoll() {
    if (pollTimer !== null) {
      scheduler.clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (!activeSession || !isLeader || pendingMerge || !scheduler.isOnline()) return;
    const session = activeSession;
    pollTimer = scheduler.setTimeout(() => {
      pollTimer = null;
      if (!isSessionCurrent(session) || !isLeader || pendingMerge) return;
      if (!scheduler.isOnline()) return;
      schedulePoll();
      if (retryAt !== null && nowMs() < retryAt) return;
      const { state, corrupt } = readSyncState(storage, session.userId);
      const needsFull =
        !corrupt &&
        state &&
        (state.lastFullReconcileAt === null ||
          nowMs() - state.lastFullReconcileAt >= fullReconcileIntervalMs);
      triggerPass({ full: Boolean(needsFull) });
    }, pollIntervalMs);
  }

  function scheduleRetry() {
    if (retryTimer !== null) {
      scheduler.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (!activeSession || !isLeader || pendingMerge || !scheduler.isOnline()) return;
    backoffAttempt += 1;
    const delay = Math.min(
      backoffBaseMs * 2 ** (backoffAttempt - 1),
      backoffMaxMs,
    );
    retryAt = nowMs() + delay;
    const session = activeSession;
    retryTimer = scheduler.setTimeout(() => {
      retryTimer = null;
      retryAt = null;
      if (!isSessionCurrent(session) || !isLeader || pendingMerge) return;
      if (!scheduler.isOnline()) return;
      triggerPass({ full: false });
    }, delay);
  }

  function resetBackoff() {
    backoffAttempt = 0;
    retryAt = null;
    if (retryTimer !== null) {
      scheduler.clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  // ---- Remote inventory / paging ----

  async function pullTablePages(session, table, initialAfter) {
    const rows = [];
    let after = initialAfter;
    while (true) {
      if (!isSessionCurrent(session)) return null;
      const page = await session.remote.pullSince(table, after, pageSize);
      if (!isSessionCurrent(session)) return null;
      if (!page || !Array.isArray(page.rows) || typeof page.more !== "boolean") {
        throw new SyncError("invalid_data", "Invalid pull response shape.");
      }
      let prevKey = after;
      for (const rawRow of page.rows) {
        const valid = validateRemoteRow(table, rawRow, session.userId);
        if (prevKey !== null && compareKey(valid, prevKey) <= 0) {
          throw new SyncError(
            "invalid_data",
            "Server rows were not strictly ordered by (updated_at, id).",
          );
        }
        rows.push(valid);
        prevKey = { updated_at: valid.updated_at, id: valid.id };
      }
      if (!page.more || page.rows.length === 0) break;
      after = prevKey;
    }
    return rows;
  }

  async function pullFullInventory(session) {
    const projects = await pullTablePages(session, "projects", null);
    if (projects === null) return null;
    const tasks = await pullTablePages(session, "tasks", null);
    if (tasks === null) return null;
    return { projects, tasks };
  }

  // ---- Push pipeline ----

  async function pushPending(session) {
    const { outbox, corrupt: outboxCorrupt } = readOutbox(storage);
    if (outboxCorrupt || !outbox) {
      throw new SyncError("storage", "Sync queue data could not be read.");
    }
    if (outbox.owner !== session.userId) return { pushed: 0, remaining: 0, error: null };
    if (outbox.entries.length === 0) {
      if (outbox.pendingUploads.length > 0) {
        outbox.pendingUploads = [];
        writeOutbox(storage, outbox);
      }
      return { pushed: 0, remaining: 0, error: null };
    }

    const ledgerRead = readProjects(storage);
    if (ledgerRead.blocked) {
      throw new SyncError("storage", "Saved data needs recovery before syncing.");
    }
    const localProjects =
      ledgerRead.raw === null ? store.projects : ledgerRead.projects;
    const stateResult = readSyncState(storage, session.userId);
    if (stateResult.corrupt || !stateResult.state) {
      throw new SyncError("storage", "Sync metadata could not be read.");
    }
    const syncState = stateResult.state;

    // Build live lookup maps from current ledger (Chief check: materialize at push time!).
    const liveProj = new Map();
    const liveTask = new Map();
    for (let pi = 0; pi < localProjects.length; pi++) {
      const p = localProjects[pi];
      liveProj.set(p.id, { project: p, index: pi });
      for (let ti = 0; ti < (p.todos || []).length; ti++) {
        const t = p.todos[ti];
        liveTask.set(t.id, { task: t, projectId: p.id, index: ti });
      }
    }

    const noopRevs = [];
    const liveProjectItems = [];
    const deletedProjectItems = [];
    const taskItems = [];

    for (const entry of outbox.entries) {
      if (entry.table === "projects") {
        const found = liveProj.get(entry.id);
        const known = syncState.knownProjects.get(entry.id);
        if (found) {
          const pos = syncState.positions.projects.has(entry.id)
            ? syncState.positions.projects.get(entry.id)
            : found.index;
          const row = projectToWrite(found.project, pos, {
            userId: session.userId,
            deleted: false,
          });
          // B-O-04: Drop leftover outbox entry if its push-time row equals known server row.
          if (known && rowPayloadsEqual("projects", row, known)) {
            noopRevs.push(entry);
          } else {
            liveProjectItems.push({
              table: "projects",
              id: entry.id,
              rev: entry.rev,
              row,
            });
          }
        } else if (entry.tombstone) {
          const row = {
            ...clone(entry.tombstone),
            user_id: session.userId,
            deleted: true,
          };
          if (known && rowPayloadsEqual("projects", row, known)) {
            noopRevs.push(entry);
          } else {
            deletedProjectItems.push({
              table: "projects",
              id: entry.id,
              rev: entry.rev,
              row,
            });
          }
        } else {
          noopRevs.push(entry);
        }
      } else if (entry.table === "tasks") {
        const found = liveTask.get(entry.id);
        const known = syncState.knownTasks.get(entry.id);
        if (found) {
          const pos = syncState.positions.tasks.has(entry.id)
            ? syncState.positions.tasks.get(entry.id)
            : found.index;
          const row = taskToWrite(found.task, found.projectId, pos, {
            userId: session.userId,
            deleted: false,
          });
          // B-O-04: Drop leftover outbox entry if its push-time row equals known server row.
          if (known && rowPayloadsEqual("tasks", row, known)) {
            noopRevs.push(entry);
          } else {
            taskItems.push({
              table: "tasks",
              id: entry.id,
              rev: entry.rev,
              live: true,
              row,
            });
          }
        } else if (entry.tombstone) {
          const row = {
            ...clone(entry.tombstone),
            user_id: session.userId,
            deleted: true,
          };
          if (known && rowPayloadsEqual("tasks", row, known)) {
            noopRevs.push(entry);
          } else {
            taskItems.push({
              table: "tasks",
              id: entry.id,
              rev: entry.rev,
              live: false,
              row,
            });
          }
        } else {
          noopRevs.push(entry);
        }
      }
    }

    if (noopRevs.length > 0) {
      await dequeueMatchingRevs(session, noopRevs);
    }

    // Phase 1: Upload required attachment blobs BEFORE any dependent task row.
    const requiredAttIds = new Set();
    for (const item of taskItems) {
      if (!item.live) continue;
      for (const att of item.row.attachments || []) {
        requiredAttIds.add(att.id);
      }
    }

    if (requiredAttIds.size > 0) {
      // Persist pending upload pins BEFORE reading blobs.
      const latestOutboxRes = readOutbox(storage);
      if (!latestOutboxRes.corrupt && latestOutboxRes.outbox) {
        const pinSet = new Set(latestOutboxRes.outbox.pendingUploads);
        let added = false;
        for (const id of requiredAttIds) {
          if (!pinSet.has(id)) {
            pinSet.add(id);
            added = true;
          }
        }
        if (added) {
          latestOutboxRes.outbox.pendingUploads = [...pinSet];
          if (!writeOutbox(storage, latestOutboxRes.outbox)) {
            throw new SyncError("storage", "Could not save sync progress");
          }
        }
      }
    }

    const failedAttErrors = new Map(); // attId -> { code, reason, transient }
    for (const attId of requiredAttIds) {
      if (!isSessionCurrent(session)) return { pushed: 0, remaining: 0, error: null };
      if (!scheduler.isOnline()) {
        throw new SyncError("offline", "Offline");
      }
      inFlightUploads.add(attId);
      try {
        const exists = await session.remote.hasBlob(attId);
        if (!isSessionCurrent(session)) return { pushed: 0, remaining: 0, error: null };
        if (!exists) {
          const blob = attachments ? await attachments.get(attId) : null;
          if (!isSessionCurrent(session)) return { pushed: 0, remaining: 0, error: null };
          if (!blob) {
            failedAttErrors.set(attId, {
              code: "missing_blob",
              reason: "Image missing on this device",
              transient: false,
            });
          } else {
            await session.remote.uploadBlob(attId, blob);
            if (!isSessionCurrent(session)) return { pushed: 0, remaining: 0, error: null };
          }
        }
      } catch (err) {
        const info = classifyError(err);
        if (info.code === "offline") throw new SyncError("offline", info.reason, err);
        if (info.code === "access_denied") {
          throw new SyncError("access_denied", info.reason, err);
        }
        failedAttErrors.set(attId, {
          code: info.code,
          reason: info.reason,
          transient: info.code === "transient",
        });
      } finally {
        inFlightUploads.delete(attId);
      }
    }

    const blockedTaskIds = new Set();
    for (const item of taskItems) {
      if (!item.live) continue;
      for (const att of item.row.attachments || []) {
        if (failedAttErrors.has(att.id)) {
          blockedTaskIds.add(item.id);
          break;
        }
      }
    }

    let pushedCount = 0;
    let firstError = null;
    const failedLiveProjectIds = new Set();

    if (failedAttErrors.size > 0) {
      firstError = [...failedAttErrors.values()][0];
    }

    async function pushPhase(table, items) {
      for (let i = 0; i < items.length; i += pushBatchSize) {
        if (!isSessionCurrent(session)) return false;
        if (!scheduler.isOnline()) throw new SyncError("offline", "Offline");
        const chunk = items.slice(i, i + pushBatchSize);
        const writes = chunk.map((c) => c.row);
        let committed;
        suppressingSelfHints = true;
        try {
          committed = await session.remote.pushRows(table, writes);
        } catch (err) {
          suppressingSelfHints = false;
          hadAmbiguousPush = true;
          const info = classifyError(err);
          if (info.code === "offline" || info.code === "access_denied") {
            throw new SyncError(info.code, info.reason, err);
          }
          if (!firstError) {
            firstError = {
              code: info.code,
              reason: info.reason,
              transient: info.code === "transient",
            };
          }
          if (table === "projects") {
            for (const c of chunk) {
              if (!c.row.deleted) failedLiveProjectIds.add(c.id);
            }
          }
          return false;
        } finally {
          suppressingSelfHints = false;
        }

        if (!isSessionCurrent(session)) return false;

        // Validate ack strictly: every submitted ID confirmed exactly once, belonging to this user.
        if (!Array.isArray(committed) || committed.length !== chunk.length) {
          hadAmbiguousPush = true;
          throw new SyncError("invalid_data", "Incomplete push acknowledgement.");
        }
        const submittedById = new Map(chunk.map((c) => [c.id, c]));
        const validatedRows = [];
        const seenAck = new Set();
        for (const rawAck of committed) {
          const valid = validateRemoteRow(table, rawAck, session.userId);
          if (!submittedById.has(valid.id) || seenAck.has(valid.id)) {
            hadAmbiguousPush = true;
            throw new SyncError("invalid_data", "Mismatched push acknowledgement.");
          }
          seenAck.add(valid.id);
          validatedRows.push({
            ack: valid,
            rev: submittedById.get(valid.id).rev,
          });
        }

        // Acknowledge under write lock, dequeuing ONLY exact matching revisions.
        await acknowledgeChunk(session, table, validatedRows);
        pushedCount += validatedRows.length;
      }
      return true;
    }

    // 1. Live projects first
    if (liveProjectItems.length > 0) {
      await pushPhase("projects", liveProjectItems);
    }

    // 2. Tasks (excluding tasks whose attachments failed or whose live parent failed)
    const eligibleTasks = taskItems.filter(
      (item) =>
        !blockedTaskIds.has(item.id) &&
        (!item.live || !failedLiveProjectIds.has(item.row.project_id)),
    );
    const withheldTaskParents = new Set(
      taskItems
        .filter((item) => !eligibleTasks.includes(item))
        .map((item) => item.row.project_id),
    );
    if (eligibleTasks.length > 0) {
      const ok = await pushPhase("tasks", eligibleTasks);
      if (!ok) {
        for (const item of eligibleTasks) {
          withheldTaskParents.add(item.row.project_id);
        }
      }
    }

    // 3. Deleted projects last (only if no dependent task failed/was withheld)
    const eligibleDeletedProjects = deletedProjectItems.filter(
      (item) => !withheldTaskParents.has(item.id),
    );
    if (eligibleDeletedProjects.length > 0) {
      await pushPhase("projects", eligibleDeletedProjects);
    }

    if (!firstError) hadAmbiguousPush = false;

    const afterOutbox = readOutbox(storage);
    const remaining =
      !afterOutbox.corrupt && afterOutbox.outbox
        ? afterOutbox.outbox.entries.length
        : 0;

    return { pushed: pushedCount, remaining, error: firstError };
  }

  async function dequeueMatchingRevs(session, itemsToRemove) {
    await withWriteLock(() => {
      if (!isSessionCurrent(session)) return;
      const { outbox, corrupt } = readOutbox(storage);
      if (corrupt || !outbox || outbox.owner !== session.userId) return;
      const revMap = new Map(
        itemsToRemove.map((it) => [`${it.table}:${it.id}`, it.rev]),
      );
      outbox.entries = outbox.entries.filter(
        (e) => revMap.get(`${e.table}:${e.id}`) !== e.rev,
      );
      pruneUnneededPendingUploads(outbox);
      if (!writeOutbox(storage, outbox)) {
        throw new SyncError("storage", "Could not save sync progress");
      }
    });
  }

  function pruneUnneededPendingUploads(outbox) {
    const ledgerRead = readProjects(storage);
    const liveProjects =
      !ledgerRead.blocked && ledgerRead.raw !== null
        ? ledgerRead.projects
        : store.projects;
    const stillNeeded = new Set(inFlightUploads);
    const pendingTaskIds = new Set();
    for (const entry of outbox.entries) {
      if (entry.table === "tasks") {
        pendingTaskIds.add(entry.id);
        for (const att of entry.tombstone?.attachments || []) {
          stillNeeded.add(att.id);
        }
      }
    }
    for (const p of liveProjects) {
      for (const t of p.todos || []) {
        if (!pendingTaskIds.has(t.id)) continue;
        for (const att of t.attachments || []) {
          stillNeeded.add(att.id);
        }
      }
    }
    outbox.pendingUploads = outbox.pendingUploads.filter((id) =>
      stillNeeded.has(id),
    );
  }

  async function acknowledgeChunk(session, table, validatedRows) {
    await withWriteLock(() => {
      if (!isSessionCurrent(session)) return;
      const { outbox, corrupt: outboxCorrupt } = readOutbox(storage);
      const { state, corrupt: stateCorrupt } = readSyncState(
        storage,
        session.userId,
      );
      if (outboxCorrupt || !outbox || stateCorrupt || !state) {
        throw new SyncError("storage", "Could not save sync progress");
      }
      if (outbox.owner !== session.userId) return;

      const knownMap =
        table === "projects" ? state.knownProjects : state.knownTasks;
      const ackedRevs = new Map();
      for (const { ack, rev } of validatedRows) {
        ackedRevs.set(ack.id, rev);
        const prev = knownMap.get(ack.id);
        if (!prev || compareTimestamps(ack.updated_at, prev.updated_at) >= 0) {
          knownMap.set(ack.id, ack);
        }
      }

      outbox.entries = outbox.entries.filter((e) => {
        if (e.table !== table) return true;
        const expectedRev = ackedRevs.get(e.id);
        return expectedRev === undefined || e.rev !== expectedRev;
      });
      pruneUnneededPendingUploads(outbox);

      if (!writeOutbox(storage, outbox) || !writeSyncState(storage, state)) {
        throw new SyncError("storage", "Could not save sync progress");
      }
    });
  }

  // ---- Pull, reconcile, project, apply ----

  async function pullAndApply(session, { full = false, confirmAmbiguous = false } = {}) {
    const stateRes = readSyncState(storage, session.userId);
    if (stateRes.corrupt || !stateRes.state) {
      throw new SyncError("storage", "Sync metadata could not be read.");
    }
    let isFullScan = Boolean(full);

    async function fetchBothTables(fullMode) {
      const cursors = stateRes.state.cursors;
      const startAfter = (cursor) => {
        if (fullMode || !cursor) return null;
        // Overlap incremental pulls by pullOverlapMs (default 5 s) using exact
        // microsecond arithmetic so transactions stamped earlier by Postgres now()
        // that commit after a later-stamped row are still picked up.
        const overlapUs = BigInt(Math.max(0, Math.trunc(pullOverlapMs))) * 1000n;
        return {
          updated_at: formatTimestampUs(parseTimestampUs(cursor.updated_at) - overlapUs),
          id: "",
        };
      };
      const projectRows = await pullTablePages(
        session,
        "projects",
        startAfter(cursors.projects),
      );
      if (projectRows === null) return null;
      const taskRows = await pullTablePages(
        session,
        "tasks",
        startAfter(cursors.tasks),
      );
      if (taskRows === null) return null;
      return { projectRows, taskRows };
    }

    let fetched = await fetchBothTables(isFullScan);
    if (fetched === null) return { restoredAny: false, deferred: false };

    function stageIntoState(baseState, { projectRows, taskRows }) {
      const nextKnownProjects = new Map(baseState.knownProjects);
      const nextKnownTasks = new Map(baseState.knownTasks);

      for (const row of projectRows) {
        const prev = nextKnownProjects.get(row.id);
        if (!prev || compareTimestamps(row.updated_at, prev.updated_at) >= 0) {
          nextKnownProjects.set(row.id, row);
        }
      }
      for (const row of taskRows) {
        const prev = nextKnownTasks.get(row.id);
        if (!prev || compareTimestamps(row.updated_at, prev.updated_at) >= 0) {
          nextKnownTasks.set(row.id, row);
        }
      }

      const advanceCursor = (oldCursor, rows) => {
        if (rows.length === 0) return oldCursor;
        const last = rows[rows.length - 1];
        const candidate = { updated_at: last.updated_at, id: last.id };
        if (oldCursor && compareKey(candidate, oldCursor) < 0) return oldCursor;
        return candidate;
      };

      return {
        nextKnownProjects,
        nextKnownTasks,
        nextCursors: {
          projects: advanceCursor(baseState.cursors.projects, projectRows),
          tasks: advanceCursor(baseState.cursors.tasks, taskRows),
        },
      };
    }

    let staged = stageIntoState(stateRes.state, fetched);

    // Check if an orphan live task exists before acquiring write lock; if so and we
    // haven't done a full scan yet, rescan both tables to exhaustion first.
    {
      const outboxCheck = readOutbox(storage);
      const ledgerCheck = readProjects(storage);
      if (!outboxCheck.corrupt && outboxCheck.outbox && !ledgerCheck.blocked) {
        const localNow =
          ledgerCheck.raw === null ? store.projects : ledgerCheck.projects;
        const probeOutbox = clone(outboxCheck.outbox);
        const probeState = {
          knownProjects: stateRes.state.knownProjects,
          knownTasks: stateRes.state.knownTasks,
          positions: {
            projects: new Map(stateRes.state.positions.projects),
            tasks: new Map(stateRes.state.positions.tasks),
          },
          placeholderDefaultId: stateRes.state.placeholderDefaultId,
        };
        const probeNeedsReconcile = !ledgerMatchesRecordedHash(
          storage,
          ledgerCheck.raw,
          session.userId,
        );
        if (probeNeedsReconcile) {
          reconcileUnqueuedLocalRows(probeState, probeOutbox, localNow);
        }
        const probe = buildCanonicalProjection({
          knownProjects: staged.nextKnownProjects,
          knownTasks: staged.nextKnownTasks,
          outboxEntries: probeOutbox.entries,
          localProjects: localNow,
          positions: probeState.positions,
          placeholderDefaultId: probeState.placeholderDefaultId,
          generateId,
          userId: session.userId,
        });
        if (probe.orphanParentIds.size > 0 && !isFullScan) {
          isFullScan = true;
          fetched = await fetchBothTables(true);
          if (fetched === null) return { restoredAny: false, requeuedAny: false, deferred: false };
          staged = stageIntoState(stateRes.state, fetched);
        }
      }
    }

    // Apply under the ledger-sync-write Web Lock (re-reading latest durable ledger & queue).
    return withWriteLock(() => {
      if (!isSessionCurrent(session)) {
        return { restoredAny: false, requeuedAny: false, deferred: false };
      }
      if (isBlocked() || isConflicted()) {
        return { restoredAny: false, requeuedAny: false, deferred: true };
      }

      const latestLedger = readProjects(storage);
      const latestOutboxRes = readOutbox(storage);
      const latestStateRes = readSyncState(storage, session.userId);
      if (
        latestLedger.blocked ||
        latestOutboxRes.corrupt ||
        !latestOutboxRes.outbox ||
        latestStateRes.corrupt ||
        !latestStateRes.state
      ) {
        throw new SyncError("storage", "Could not save sync progress");
      }

      const outbox = latestOutboxRes.outbox;
      if (outbox.owner !== session.userId) {
        return { restoredAny: false, requeuedAny: false, deferred: false };
      }
      const state = latestStateRes.state;

      // Re-merge fetched rows on top of latest durable state (in case a push ack updated knownRows while paging).
      const merged = stageIntoState(state, fetched);

      const localNow =
        latestLedger.raw === null ? store.projects : latestLedger.projects;
      // If disk diverged from our in-memory store (external write), abort apply without advancing cursor!
      if (
        latestLedger.raw !== null &&
        !domainProjectsEqual(localNow, store.projects)
      ) {
        return { restoredAny: false, requeuedAny: false, deferred: true };
      }

      // B-O-02 / R2-B-01: Run reconcile ONLY when the on-disk ledger's hash differs from
      // the engine's recorded ledger hash (meaning a non-engine writer changed todo-projects).
      // If a prior state write failed after applyRemote, disk matches the recorded hash,
      // so reconcile does not run and this pull safely re-fetches from the old cursor.
      const needsReconcile = !ledgerMatchesRecordedHash(
        storage,
        latestLedger.raw,
        session.userId,
      );
      const reconciledLocal = needsReconcile
        ? reconcileUnqueuedLocalRows(state, outbox, localNow)
        : { outboxChanged: false, stateChanged: false, queuedCount: 0 };
      if (reconciledLocal.outboxChanged) {
        if (!writeOutbox(storage, outbox)) {
          throw new SyncError("storage", "Could not save sync progress");
        }
      }

      // If retrying after an ambiguous push failure (Scenario 15), confirm any pending
      // outbox entry whose materialized payload matches the latest remote row exactly!
      if (confirmAmbiguous && outbox.entries.length > 0) {
        const liveProjMap = new Map();
        const liveTaskMap = new Map();
        for (let pi = 0; pi < localNow.length; pi++) {
          const p = localNow[pi];
          liveProjMap.set(p.id, { project: p, index: pi });
          for (let ti = 0; ti < (p.todos || []).length; ti++) {
            const t = p.todos[ti];
            liveTaskMap.set(t.id, { task: t, projectId: p.id, index: ti });
          }
        }
        const confirmedKeys = new Set();
        for (const entry of outbox.entries) {
          const remoteRow =
            entry.table === "projects"
              ? merged.nextKnownProjects.get(entry.id)
              : merged.nextKnownTasks.get(entry.id);
          if (!remoteRow) continue;
          let expected;
          if (entry.table === "projects") {
            const found = liveProjMap.get(entry.id);
            if (found) {
              const pos = state.positions.projects.has(entry.id)
                ? state.positions.projects.get(entry.id)
                : found.index;
              expected = projectToWrite(found.project, pos, { deleted: false });
            } else if (entry.tombstone) {
              expected = { ...entry.tombstone, deleted: true };
            }
          } else {
            const found = liveTaskMap.get(entry.id);
            if (found) {
              const pos = state.positions.tasks.has(entry.id)
                ? state.positions.tasks.get(entry.id)
                : found.index;
              expected = taskToWrite(found.task, found.projectId, pos, {
                deleted: false,
              });
            } else if (entry.tombstone) {
              expected = { ...entry.tombstone, deleted: true };
            }
          }
          if (expected && rowPayloadsEqual(entry.table, expected, remoteRow)) {
            confirmedKeys.add(`${entry.table}:${entry.id}:${entry.rev}`);
          }
        }
        if (confirmedKeys.size > 0) {
          outbox.entries = outbox.entries.filter(
            (e) => !confirmedKeys.has(`${e.table}:${e.id}:${e.rev}`),
          );
          pruneUnneededPendingUploads(outbox);
          if (!writeOutbox(storage, outbox)) {
            throw new SyncError("storage", "Could not save sync progress");
          }
        }
      }

      const { projMap, taskMap, orphanParentIds } = buildCanonicalProjection({
        knownProjects: merged.nextKnownProjects,
        knownTasks: merged.nextKnownTasks,
        outboxEntries: outbox.entries,
        localProjects: localNow,
        positions: state.positions,
        placeholderDefaultId: state.placeholderDefaultId,
        generateId,
        userId: session.userId,
      });

      const materialized = materializeProjectedLedger({
        projMap,
        taskMap,
        restoredParentIds: orphanParentIds,
        localProjects: localNow,
        placeholderDefaultId: state.placeholderDefaultId,
        generateId,
      });

      const changed = !domainProjectsEqual(store.projects, materialized.projects);

      // Protect active user drafts in the leader tab: do NOT overwrite ledger or advance cursor!
      if (changed && isDirty()) {
        let stateSaved = true;
        if (reconciledLocal.stateChanged) {
          stateSaved = writeSyncState(storage, state);
        }
        if (needsReconcile && stateSaved && typeof latestLedger.raw === "string") {
          writeLedgerHash(storage, hashLedgerText(latestLedger.raw), session.userId);
        }
        return {
          restoredAny: false,
          requeuedAny: reconciledLocal.queuedCount > 0,
          deferred: true,
          dirtyDeferred: true,
        };
      }

      // If any deleted/missing parents were restored (Chief decision #2), enqueue them
      // in the outbox FIRST so they get pushed live on the immediate follow-up pass.
      if (materialized.restoredProjects.length > 0) {
        const byKey = new Map(outbox.entries.map((e) => [`${e.table}:${e.id}`, e]));
        for (const p of materialized.restoredProjects) {
          byKey.set(`projects:${p.id}`, {
            table: "projects",
            id: p.id,
            rev: generateId(),
          });
          materialized.positions.projects.set(p.id, p.position);
        }
        outbox.entries = [...byKey.values()];
        if (!writeOutbox(storage, outbox)) {
          throw new SyncError("storage", "Could not save sync progress");
        }
      }

      if (changed) {
        store.applyRemote(materialized.projects, { dismissUndo: true });
      }

      state.knownProjects = merged.nextKnownProjects;
      state.knownTasks = merged.nextKnownTasks;
      state.cursors = merged.nextCursors;
      state.positions = materialized.positions;
      state.placeholderDefaultId = materialized.placeholderDefaultId;
      if (isFullScan) {
        state.lastFullReconcileAt = nowMs();
      }
      if (!writeSyncState(storage, state)) {
        throw new SyncError("storage", "Could not save sync progress");
      }

      if (!changed && typeof latestLedger.raw === "string") {
        if (needsReconcile) {
          writeLedgerHash(storage, hashLedgerText(latestLedger.raw), session.userId);
        }
        lastObservedLedgerRaw = latestLedger.raw;
      }

      if (changed) {
        try {
          onApplied({ changed: true });
        } catch {}
      }

      return {
        restoredAny: materialized.restoredProjects.length > 0,
        requeuedAny: reconciledLocal.queuedCount > 0,
        deferred: false,
      };
    });
  }

  // ---- Complete sync pass orchestration ----

  function triggerPass({ full = false, force = false } = {}) {
    if (!activeSession || !isLeader || pendingMerge) {
      return activePass?.session === activeSession
        ? activePass.promise
        : Promise.resolve();
    }
    if (!scheduler.isOnline()) {
      const waiting = readSafeOutboxWaiting(activeSession.userId);
      setStatus({
        phase: "offline",
        waiting,
        reason: "Offline",
        lastSyncedAt: getLastSyncedAtFor(activeSession.userId),
      });
      return Promise.resolve();
    }
    if (force) resetBackoff();
    if (!force && retryAt !== null && nowMs() < retryAt) {
      return activePass?.session === activeSession
        ? activePass.promise
        : Promise.resolve();
    }
    if (activePass && activePass.session === activeSession) {
      rerunRequested = true;
      rerunFull = rerunFull || full;
      return activePass.promise;
    }

    const session = activeSession;
    const passRecord = { session, promise: null };
    activePass = passRecord;
    const promise = (async () => {
      let currentFull = full;
      try {
        while (true) {
          rerunRequested = false;
          rerunFull = false;
          if (!isSessionCurrent(session) || !isLeader || pendingMerge) break;
          if (isBlocked() || isConflicted()) break;
          const localHealthLedger = readProjects(storage);
          const localHealthOutbox = readOutbox(storage);
          const localHealthState = readSyncState(storage, session.userId);
          if (
            localHealthLedger.blocked ||
            localHealthOutbox.corrupt ||
            !localHealthOutbox.outbox ||
            localHealthState.corrupt ||
            !localHealthState.state
          ) {
            setStatus({
              phase: "error",
              waiting: 0,
              reason: localHealthLedger.blocked
                ? "Saved data needs recovery before syncing."
                : localHealthOutbox.corrupt
                  ? "Sync queue data could not be read."
                  : "Sync metadata could not be read.",
              lastSyncedAt: null,
            });
            break;
          }

          const waitingStart = readSafeOutboxWaiting(session.userId);
          const prevLastSyncedAt = getLastSyncedAtFor(session.userId);
          setStatus({
            phase: "syncing",
            waiting: waitingStart,
            reason: null,
            lastSyncedAt: prevLastSyncedAt,
          });

          try {
            // If a previous push failed ambiguously (Scenario 15), pull first to
            // confirm any already-committed rows before retrying remaining writes.
            if (hadAmbiguousPush) {
              await pullAndApply(session, { full: currentFull, confirmAmbiguous: true });
              if (!isSessionCurrent(session) || !isLeader) break;
            }

            const pushRes = await pushPending(session);
            if (!isSessionCurrent(session) || !isLeader) break;

            const pullRes = await pullAndApply(session, { full: currentFull });
            if (!isSessionCurrent(session) || !isLeader) break;

            if (pullRes.restoredAny || pullRes.requeuedAny) {
              // Immediately push restored parent(s) (Chief decision #2) or newly queued local rows (B-O-02).
              rerunRequested = true;
              currentFull = false;
              continue;
            }

            const waitingEnd = readSafeOutboxWaiting(session.userId);
            if (pullRes.dirtyDeferred) {
              setStatus({
                phase: "error",
                waiting: waitingEnd,
                reason: "Finish your current edit to apply updates.",
                lastSyncedAt: prevLastSyncedAt,
              });
              break;
            }

            if (pushRes.error) {
              setStatus({
                phase: "error",
                waiting: waitingEnd,
                reason: pushRes.error.reason,
                lastSyncedAt: prevLastSyncedAt,
              });
              if (pushRes.error.transient) {
                scheduleRetry();
              }
              break;
            }

            if (waitingEnd > 0) {
              // New local edit arrived while this pass was running -> run one follow-up pass.
              if (rerunRequested) {
                currentFull = rerunFull;
                continue;
              }
              setStatus({
                phase: "syncing",
                waiting: waitingEnd,
                reason: null,
                lastSyncedAt: prevLastSyncedAt,
              });
              scheduleDebouncedSync();
              break;
            }

            // Full success!
            resetBackoff();
            const syncedAt = new Date(nowMs()).toISOString();
            const finalStateRes = readSyncState(storage, session.userId);
            if (!finalStateRes.corrupt && finalStateRes.state) {
              finalStateRes.state.lastSyncedAt = syncedAt;
              if (!writeSyncState(storage, finalStateRes.state)) {
                throw new SyncError("storage", "Could not save sync progress");
              }
            }
            setStatus({
              phase: "synced",
              waiting: 0,
              reason: null,
              lastSyncedAt: syncedAt,
            });
          } catch (err) {
            if (!isSessionCurrent(session) || !isLeader) break;
            const info = classifyError(err);
            const waitingNow = readSafeOutboxWaiting(session.userId);
            if (info.code === "offline") {
              clearTimers();
              setStatus({
                phase: "offline",
                waiting: waitingNow,
                reason: "Offline",
                lastSyncedAt: prevLastSyncedAt,
              });
              break;
            }
            setStatus({
              phase: "error",
              waiting: waitingNow,
              reason: info.reason,
              lastSyncedAt: prevLastSyncedAt,
            });
            if (info.code === "transient") {
              scheduleRetry();
            }
            break;
          }

          if (rerunRequested) {
            currentFull = rerunFull;
            continue;
          }
          break;
        }
      } finally {
        if (activePass === passRecord) {
          activePass = null;
        }
      }
    })();

    passRecord.promise = promise;
    return promise;
  }

  // ---- Backup helper for merge & account-switch offers ----

  async function buildDeviceBackup() {
    const projects = clone(store.projects);
    const files = {};
    let missingImagesCount = 0;
    const seen = new Set();
    const canRead = attachments ? await attachments.checkAvailable() : false;
    for (const project of projects) {
      for (const todo of project.todos || []) {
        for (const att of todo.attachments || []) {
          if (seen.has(att.id)) continue;
          seen.add(att.id);
          if (!canRead) {
            missingImagesCount += 1;
            continue;
          }
          const blob = await attachments.get(att.id);
          if (!blob) {
            missingImagesCount += 1;
            continue;
          }
          const buffer = await blob.arrayBuffer();
          files[att.id] = {
            type: blob.type || att.type,
            data: encodeBase64(new Uint8Array(buffer)),
          };
        }
      }
    }
    const json = exportBackup(projects, files);
    const datePart = new Date(nowMs()).toISOString().slice(0, 10);
    return {
      json,
      filename: `ledger-${datePart}.json`,
      imageCount: Object.keys(files).length,
      missingImagesCount,
    };
  }

  // ---- First sign-in, merge preview, and account switch ----

  function computeMergeRevision(localProjects, outbox, inventory) {
    return hashLedgerText(
      JSON.stringify({
        local: localProjects,
        outbox,
        inventory: {
          projects: inventory?.projects ?? [],
          tasks: inventory?.tasks ?? [],
        },
      }),
    );
  }

  function analyzeCombineMerge(localProjects, inventory, existingState) {
    const remoteProjMap = new Map(inventory.projects.map((p) => [p.id, p]));
    const remoteTaskMap = new Map(inventory.tasks.map((t) => [t.id, t]));
    const knownProjMap = existingState?.knownProjects ?? new Map();
    const knownTaskMap = existingState?.knownTasks ?? new Map();

    const collisions = [];
    const deviceTaskCount = localProjects.reduce(
      (n, p) => n + (p.todos?.length || 0),
      0,
    );
    const deviceAttachmentIds = collectReferencedAttachmentIds(localProjects);

    for (const p of localProjects) {
      const rp = remoteProjMap.get(p.id);
      if (rp) {
        const localRow = projectToWrite(p, 0, { deleted: false });
        if (rp.deleted || !rowContentsEqual("projects", localRow, rp)) {
          const known = knownProjMap.get(p.id);
          const hasComparableServer =
            known &&
            known.user_id === rp.user_id &&
            compareTimestamps(known.updated_at, rp.updated_at) <= 0 &&
            rowContentsEqual("projects", localRow, known);
          if (!hasComparableServer) {
            collisions.push({
              kind: "project",
              id: p.id,
              device: { name: p.name },
              account: { name: rp.name, deleted: rp.deleted },
              resolution: "keep-device-copy",
            });
          }
        }
      } else if (remoteTaskMap.has(p.id)) {
        collisions.push({
          kind: "cross-kind",
          id: p.id,
          device: { type: "project", name: p.name },
          account: { type: "task", title: remoteTaskMap.get(p.id).title },
          resolution: "keep-device-copy",
        });
      }

      for (const t of p.todos || []) {
        const rt = remoteTaskMap.get(t.id);
        if (rt) {
          const localRow = taskToWrite(t, p.id, 0, { deleted: false });
          if (rt.deleted || !rowContentsEqual("tasks", localRow, rt)) {
            const known = knownTaskMap.get(t.id);
            const hasComparableServer =
              known &&
              known.user_id === rt.user_id &&
              compareTimestamps(known.updated_at, rt.updated_at) <= 0 &&
              rowContentsEqual("tasks", localRow, known);
            if (!hasComparableServer) {
              collisions.push({
                kind: "task",
                id: t.id,
                device: { title: t.title, projectId: p.id },
                account: {
                  title: rt.title,
                  projectId: rt.project_id,
                  deleted: rt.deleted,
                },
                resolution: "keep-device-copy",
              });
            }
          }
        } else if (remoteProjMap.has(t.id)) {
          collisions.push({
            kind: "cross-kind",
            id: t.id,
            device: { type: "task", title: t.title },
            account: { type: "project", name: remoteProjMap.get(t.id).name },
            resolution: "keep-device-copy",
          });
        }
      }
    }

    const liveRemoteProjects = inventory.projects.filter((p) => !p.deleted);
    const liveRemoteTasks = inventory.tasks.filter((t) => !t.deleted);
    const tombstones =
      inventory.projects.filter((p) => p.deleted).length +
      inventory.tasks.filter((t) => t.deleted).length;

    return {
      deviceCounts: {
        projects: localProjects.length,
        tasks: deviceTaskCount,
        attachments: deviceAttachmentIds.size,
      },
      accountCounts: {
        projects: liveRemoteProjects.length,
        tasks: liveRemoteTasks.length,
        totalRows: inventory.projects.length + inventory.tasks.length,
        tombstones,
      },
      collisions,
    };
  }

  async function clearPreviousOwnerDeviceData(
    oldOwner,
    { expectedRevision = null, session = null } = {},
  ) {
    return withWriteLock(async () => {
      if (session && !isSessionCurrent(session)) {
        return { status: "cancelled" };
      }
      // B-O-03 / R2-B-04: Re-check isDirty INSIDE the write lock before wiping anything.
      if (isDirty()) {
        return { status: "dirty" };
      }

      const ledgerRead = readProjects(storage);
      const outboxRes = readOutbox(storage);
      const localProjects =
        !ledgerRead.blocked && ledgerRead.raw !== null
          ? ledgerRead.projects
          : store.projects;

      // R2-B-04: Re-check revision INSIDE the write lock when expectedRevision is supplied.
      if (expectedRevision !== null) {
        if (ledgerRead.blocked || outboxRes.corrupt || !outboxRes.outbox) {
          throw new SyncError("storage", "Sync queue data could not be read.");
        }
        const currentRev = computeMergeRevision(localProjects, outboxRes.outbox, null);
        if (currentRev !== expectedRevision) {
          return {
            status: "stale",
            revision: currentRev,
            localProjects,
            outbox: outboxRes.outbox,
          };
        }
      }

      // Collect attachment IDs from the old owner's ledger, Undo, outbox, and knownTasks
      // BEFORE resetting storage so we can delete them LAST without losing references.
      const toDeleteBlobs = new Set(collectReferencedAttachmentIds(localProjects));
      for (const id of collectReferencedAttachmentIds(store.projects)) {
        toDeleteBlobs.add(id);
      }
      if (store.undoProjects) {
        for (const id of collectReferencedAttachmentIds(store.undoProjects)) {
          toDeleteBlobs.add(id);
        }
      }
      if (!outboxRes.corrupt && outboxRes.outbox) {
        for (const id of outboxRes.outbox.pendingUploads) toDeleteBlobs.add(id);
        for (const e of outboxRes.outbox.entries) {
          if (e.table === "tasks" && e.tombstone?.attachments) {
            for (const att of e.tombstone.attachments) toDeleteBlobs.add(att.id);
          }
        }
      }
      const effectiveOldOwner =
        oldOwner ??
        (!outboxRes.corrupt && outboxRes.outbox ? outboxRes.outbox.owner : null);
      if (effectiveOldOwner) {
        const oldStateRes = readSyncState(storage, effectiveOldOwner);
        if (!oldStateRes.corrupt && oldStateRes.state) {
          for (const t of oldStateRes.state.knownTasks.values()) {
            for (const att of t.attachments || []) toDeleteBlobs.add(att.id);
          }
        }
      }

      // R2-B-04: Reset outbox and ledger FIRST (before deleting any blobs).
      const freshDefault = createProject("Default");
      const emptyOutbox = createEmptyOutbox();
      if (!writeOutbox(storage, emptyOutbox)) {
        throw new SyncError("storage", "Could not save sync progress");
      }
      try {
        storage.removeItem?.(STORAGE_KEY);
        storage.removeItem?.(APPLIED_KEY);
        storage.removeItem?.(LEDGER_HASH_KEY);
        if (effectiveOldOwner) {
          storage.removeItem?.(`${STATE_KEY_PREFIX}${effectiveOldOwner}`);
        }
      } catch {}
      store.refreshExternal([freshDefault], { dismissUndo: true });
      lastObservedLedgerRaw = null;
      untouchedDefaultId = freshDefault.id;
      try {
        onAccountSwitch();
      } catch {}
      try {
        onApplied({ changed: true });
      } catch {}

      // R2-B-04: Delete the old account's blobs LAST.
      if (attachments) {
        for (const id of toDeleteBlobs) {
          try {
            await attachments.delete(id);
          } catch {}
        }
      }
      return { status: "cleared" };
    });
  }

  function finishBindingAndStartSync(session, { full = true } = {}) {
    if (!isSessionCurrent(session) || !isLeader) return Promise.resolve();
    if (!unsubscribeRemote && typeof session.remote.subscribe === "function") {
      unsubscribeRemote = session.remote.subscribe(() => {
        if (!isSessionCurrent(session) || !isLeader || pendingMerge) return;
        if (suppressingSelfHints) return;
        if (!scheduler.isOnline()) return;
        if (retryAt !== null && nowMs() < retryAt) return;
        triggerPass({ full: false });
      });
    }
    schedulePoll();
    return triggerPass({ full });
  }

  async function runInitialLeaderHandshake(session) {
    if (!isSessionCurrent(session) || !isLeader) return;
    if (isBlocked() || isConflicted()) {
      setStatus({
        phase: "error",
        waiting: 0,
        reason: "Saved data needs recovery before syncing.",
        lastSyncedAt: null,
      });
      return;
    }

    const ledgerRead = readProjects(storage);
    if (ledgerRead.blocked) {
      setStatus({
        phase: "error",
        waiting: 0,
        reason: "Saved data needs recovery before syncing.",
        lastSyncedAt: null,
      });
      return;
    }
    const outboxRes = readOutbox(storage);
    if (outboxRes.corrupt || !outboxRes.outbox) {
      setStatus({
        phase: "error",
        waiting: 0,
        reason: "Sync queue data could not be read.",
        lastSyncedAt: null,
      });
      return;
    }
    const stateRes = readSyncState(storage, session.userId);
    if (stateRes.corrupt || !stateRes.state) {
      setStatus({
        phase: "error",
        waiting: 0,
        reason: "Sync metadata could not be read.",
        lastSyncedAt: null,
      });
      return;
    }

    const outbox = outboxRes.outbox;
    const state = stateRes.state;
    const localProjects =
      ledgerRead.raw === null ? store.projects : ledgerRead.projects;

    // 1. Account switch check (B-O-03: ALWAYS route an account switch through the explicit
    // switch decision with Download backup and "Use the new account" confirmation — never silent wipe).
    if (outbox.owner !== null && outbox.owner !== session.userId) {
      const oldStateRes = readSyncState(storage, outbox.owner);
      const oldState = !oldStateRes.corrupt ? oldStateRes.state : null;
      const unsyncedCount = countUnsyncedLocalChanges(
        outbox,
        oldState,
        localProjects,
      );
      const deviceCounts = {
        projects: localProjects.length,
        tasks: localProjects.reduce((n, p) => n + (p.todos?.length || 0), 0),
        attachments: collectReferencedAttachmentIds(localProjects).size,
      };
      const revision = computeMergeRevision(localProjects, outbox, null);
      const msg =
        unsyncedCount > 0
          ? `This device has data from another account (${unsyncedCount} ${unsyncedCount === 1 ? "change" : "changes"} from the other account ${unsyncedCount === 1 ? "hasn't" : "haven't"} synced).`
          : "This device has data from another account.";
      setStatus({
        phase: "idle",
        waiting: unsyncedCount,
        reason: msg,
        lastSyncedAt: null,
      });
      emitMergeNeeded({
        kind: "account-switch",
        previousOwner: outbox.owner,
        targetUserId: session.userId,
        unsyncedCount,
        deviceCounts,
        message: msg,
        confirmLabel: "Use the new account",
        revision,
        choices: ["use-new-account", "cancel"],
        prepareBackup: () => buildDeviceBackup(),
      });
      return;
    }

    // 2. Returning to the same linked owner: reconcile unqueued local edits ONLY if the
    // on-disk ledger hash differs from the engine's recorded hash (B-O-02 / R2-B-01),
    // then resume queue & cursors directly.
    if (outbox.owner === session.userId && state.linked) {
      try {
        await withWriteLock(() => {
          if (!isSessionCurrent(session)) return;
          const latestLedger = readProjects(storage);
          const latestOutboxRes = readOutbox(storage);
          const latestStateRes = readSyncState(storage, session.userId);
          if (
            latestLedger.blocked ||
            latestOutboxRes.corrupt ||
            !latestOutboxRes.outbox ||
            latestStateRes.corrupt ||
            !latestStateRes.state
          ) {
            throw new SyncError("storage", "Could not save sync progress");
          }
          if (latestOutboxRes.outbox.owner !== session.userId) return;
          const localNow =
            latestLedger.raw === null ? store.projects : latestLedger.projects;
          const needsReconcile = !ledgerMatchesRecordedHash(
            storage,
            latestLedger.raw,
            session.userId,
          );
          if (needsReconcile) {
            const rec = reconcileUnqueuedLocalRows(
              latestStateRes.state,
              latestOutboxRes.outbox,
              localNow,
            );
            if (rec.outboxChanged && !writeOutbox(storage, latestOutboxRes.outbox)) {
              throw new SyncError("storage", "Could not save sync progress");
            }
            if (rec.stateChanged && !writeSyncState(storage, latestStateRes.state)) {
              throw new SyncError("storage", "Could not save sync progress");
            }
            if (typeof latestLedger.raw === "string") {
              writeLedgerHash(
                storage,
                hashLedgerText(latestLedger.raw),
                session.userId,
              );
            }
          }
        });
      } catch (err) {
        if (!isSessionCurrent(session)) return;
        const info = classifyError(err);
        setStatus({
          phase: "error",
          waiting: readSafeOutboxWaiting(session.userId),
          reason: info.reason,
          lastSyncedAt: state.lastSyncedAt,
        });
        return;
      }
      if (!isSessionCurrent(session) || !isLeader) return;
      const refreshedOutboxRes = readOutbox(storage);
      if (refreshedOutboxRes.corrupt || !refreshedOutboxRes.outbox) return;
      const currentOutbox = refreshedOutboxRes.outbox;
      if (!scheduler.isOnline()) {
        setStatus({
          phase: "offline",
          waiting: currentOutbox.entries.length,
          reason: "Offline",
          lastSyncedAt: state.lastSyncedAt,
        });
        return;
      }
      await finishBindingAndStartSync(session, { full: true });
      return;
    }

    // 3. Unbound device (first sign-in): scan full remote inventory before deciding.
    if (!scheduler.isOnline()) {
      setStatus({
        phase: "offline",
        waiting: 0,
        reason: "Offline",
        lastSyncedAt: null,
      });
      return;
    }

    setStatus({
      phase: "syncing",
      waiting: 0,
      reason: null,
      lastSyncedAt: null,
    });

    let inventory;
    try {
      inventory = await pullFullInventory(session);
    } catch (err) {
      if (!isSessionCurrent(session) || !isLeader) return;
      const info = classifyError(err);
      setStatus({
        phase: info.code === "offline" ? "offline" : "error",
        waiting: 0,
        reason: info.reason,
        lastSyncedAt: null,
      });
      if (info.code === "transient") scheduleRetry();
      return;
    }
    if (inventory === null || !isSessionCurrent(session) || !isLeader) return;

    // Re-read outbox after async inventory read.
    const postScanOutboxRes = readOutbox(storage);
    if (postScanOutboxRes.corrupt || !postScanOutboxRes.outbox) return;
    const postOutbox = postScanOutboxRes.outbox;

    // Precedence 1: Account has zero rows across both tables (tombstones included).
    if (inventory.projects.length === 0 && inventory.tasks.length === 0) {
      await withWriteLock(() => {
        if (!isSessionCurrent(session)) return;
        const seedEntries = [];
        const seedUploads = new Set();
        const nextPositions = { projects: new Map(), tasks: new Map() };
        for (let pi = 0; pi < store.projects.length; pi++) {
          const p = store.projects[pi];
          nextPositions.projects.set(p.id, pi);
          seedEntries.push({ table: "projects", id: p.id, rev: generateId() });
          for (let ti = 0; ti < (p.todos || []).length; ti++) {
            const t = p.todos[ti];
            nextPositions.tasks.set(t.id, ti);
            seedEntries.push({ table: "tasks", id: t.id, rev: generateId() });
            for (const att of t.attachments || []) {
              if (att?.id) seedUploads.add(att.id);
            }
          }
        }
        const boundOutbox = {
          version: 1,
          owner: session.userId,
          entries: seedEntries,
          pendingUploads: [...seedUploads],
        };
        const nextState = createEmptySyncState(session.userId);
        nextState.linked = true;
        nextState.positions = nextPositions;
        if (!writeOutbox(storage, boundOutbox) || !writeSyncState(storage, nextState)) {
          throw new SyncError("storage", "Could not save sync progress");
        }
        // Persist current ledger if it was only in memory (fresh Default), or record
        // the ledger fingerprint for an already-persisted ledger (R2-B-01).
        const existingRaw = storage.getItem(STORAGE_KEY);
        if (existingRaw === null) {
          if (!persistSyncLedger(store.projects, session.userId)) {
            throw new SyncError("storage", "Could not save sync progress");
          }
        } else if (existingRaw === lastObservedLedgerRaw) {
          // R3-B-01: fingerprint only the exact ledger this tab's seed came from.
          if (!writeLedgerHash(storage, hashLedgerText(existingRaw), session.userId)) {
            throw new SyncError("storage", "Could not save sync progress");
          }
        }
        // Otherwise another tab wrote todo-projects during the inventory fetch: record no
        // fingerprint, so the first pass reconciles that write instead of stranding it, and
        // keep lastObservedLedgerRaw so this tab's stale saves hit the R2-B-02 conflict path.
      });
      await finishBindingAndStartSync(session, { full: true });
      return;
    }

    // Precedence 2: Device is provably untouched and account has history -> adopt account.
    if (isDeviceUntouched(postOutbox)) {
      let adopted;
      try {
        adopted = await adoptAccountInventory(session, inventory, { automatic: true });
      } catch (err) {
        if (!isSessionCurrent(session)) return;
        const info = classifyError(err);
        setStatus({
          phase: "error",
          waiting: 0,
          reason: info.reason,
          lastSyncedAt: null,
        });
        return;
      }
      if (adopted === false) {
        // R3-B-02: the device changed while the lock was pending. Re-run this first-sign-in
        // handshake (not an ordinary pass: the device is still unbound) so the merge rules
        // decide again. While another tab's conflict is open, wait for the reload instead.
        if (!isSessionCurrent(session) || !isLeader) return;
        if (isConflicted()) {
          setStatus({
            phase: "idle",
            waiting: 0,
            reason: "Reload to finish signing in.",
            lastSyncedAt: null,
          });
          return;
        }
        return runInitialLeaderHandshake(session);
      }
      await finishBindingAndStartSync(session, { full: false });
      return;
    }

    // Precedence 3: Both have data, or "untouched" is uncertain -> request explicit merge choice.
    const preview = analyzeCombineMerge(store.projects, inventory, state);
    const revision = computeMergeRevision(store.projects, postOutbox, inventory);
    setStatus({
      phase: "idle",
      waiting: 0,
      reason: "Choose how to combine your data.",
      lastSyncedAt: null,
    });
    emitMergeNeeded({
      kind: "first-signin-merge",
      userId: session.userId,
      deviceCounts: preview.deviceCounts,
      accountCounts: preview.accountCounts,
      collisions: preview.collisions,
      revision,
      defaultChoice: "combine",
      choices: ["combine", "use-account", "cancel"],
      prepareBackup: () => buildDeviceBackup(),
      _inventory: inventory,
    });
  }

  async function adoptAccountInventory(session, inventory, { automatic = false } = {}) {
    const knownProjects = new Map(inventory.projects.map((p) => [p.id, p]));
    const knownTasks = new Map(inventory.tasks.map((t) => [t.id, t]));
    const cursors = {
      projects: inventory.projects.length
        ? {
            updated_at: inventory.projects[inventory.projects.length - 1].updated_at,
            id: inventory.projects[inventory.projects.length - 1].id,
          }
        : null,
      tasks: inventory.tasks.length
        ? {
            updated_at: inventory.tasks[inventory.tasks.length - 1].updated_at,
            id: inventory.tasks[inventory.tasks.length - 1].id,
          }
        : null,
    };

    let adopted = false;
    await withWriteLock(() => {
      if (!isSessionCurrent(session)) return;
      // R3-B-02: re-check inside the lock. Another tab's first save or a conflict means
      // the device is no longer provably untouched, so abort and let the merge rules run.
      // An explicit "use the account's data" choice has its own revision check, so only
      // the automatic (untouched-device) adopt re-checks here.
      const lockedOutbox = automatic ? readOutbox(storage) : null;
      if (
        automatic && (isConflicted() ||
        lockedOutbox.corrupt ||
        !lockedOutbox.outbox ||
        !isDeviceUntouched(lockedOutbox.outbox) ||
        tryGetItem(STORAGE_KEY).value !== lastObservedLedgerRaw)
      ) {
        return;
      }
      adopted = true;
      const { projMap, taskMap, orphanParentIds } = buildCanonicalProjection({
        knownProjects,
        knownTasks,
        outboxEntries: [],
        localProjects: store.projects,
        positions: { projects: new Map(), tasks: new Map() },
        placeholderDefaultId: null,
        generateId,
        userId: session.userId,
      });
      const materialized = materializeProjectedLedger({
        projMap,
        taskMap,
        restoredParentIds: orphanParentIds,
        localProjects: store.projects,
        placeholderDefaultId: null,
        generateId,
      });

      const entries = materialized.restoredProjects.map((p) => ({
        table: "projects",
        id: p.id,
        rev: generateId(),
      }));
      const boundOutbox = {
        version: 1,
        owner: session.userId,
        entries,
        pendingUploads: [],
      };
      if (!writeOutbox(storage, boundOutbox)) {
        throw new SyncError("storage", "Could not save sync progress");
      }

      store.applyRemote(materialized.projects, { dismissUndo: true, unblock: true });

      const nextState = createEmptySyncState(session.userId);
      nextState.linked = true;
      nextState.cursors = cursors;
      nextState.knownProjects = knownProjects;
      nextState.knownTasks = knownTasks;
      nextState.positions = materialized.positions;
      nextState.placeholderDefaultId = materialized.placeholderDefaultId;
      nextState.lastFullReconcileAt = nowMs();
      if (entries.length === 0) {
        nextState.lastSyncedAt = new Date(nowMs()).toISOString();
      }
      if (!writeSyncState(storage, nextState)) {
        throw new SyncError("storage", "Could not save sync progress");
      }
      try {
        onApplied({ changed: true });
      } catch {}
    });
    return adopted;
  }

  async function commitCombineMerge(session, inventory, existingState) {
    const knownProjects = new Map(inventory.projects.map((p) => [p.id, p]));
    const knownTasks = new Map(inventory.tasks.map((t) => [t.id, t]));
    const cursors = {
      projects: inventory.projects.length
        ? {
            updated_at: inventory.projects[inventory.projects.length - 1].updated_at,
            id: inventory.projects[inventory.projects.length - 1].id,
          }
        : null,
      tasks: inventory.tasks.length
        ? {
            updated_at: inventory.tasks[inventory.tasks.length - 1].updated_at,
            id: inventory.tasks[inventory.tasks.length - 1].id,
          }
        : null,
    };

    const existingNamesLower = new Set();
    let maxProjPos = -1;
    const maxTaskPosByProj = new Map();
    const usedIds = new Set();
    const liveAccountAttachmentIds = new Set();
    const tombstonedAccountAttachmentIds = new Set();
    const usedAttachmentIds = new Set();

    for (const p of knownProjects.values()) {
      usedIds.add(p.id);
      if (!p.deleted) {
        existingNamesLower.add(p.name.trim().toLocaleLowerCase());
        if (p.position > maxProjPos) maxProjPos = p.position;
      }
    }
    for (const t of knownTasks.values()) {
      usedIds.add(t.id);
      if (!t.deleted) {
        const curMax = maxTaskPosByProj.get(t.project_id) ?? -1;
        if (t.position > curMax) maxTaskPosByProj.set(t.project_id, t.position);
        for (const att of t.attachments || []) {
          liveAccountAttachmentIds.add(att.id);
          usedAttachmentIds.add(att.id);
        }
      } else {
        for (const att of t.attachments || []) {
          tombstonedAccountAttachmentIds.add(att.id);
        }
      }
    }

    const nextOutboxEntries = [];
    const nextPendingUploads = new Set();
    const localExtraProjects = new Map(); // id -> ProjectWrite
    const localExtraTasks = new Map(); // id -> TaskWrite
    const reparentMap = new Map(); // oldProjectId -> newProjectId (when account project was deleted or cross-kind)
    const writtenBlobIds = [];
    const staleLocalReplacements = []; // { id, remoteBlob }

    const allocId = () => {
      let id = generateId();
      while (usedIds.has(id)) id = generateId();
      usedIds.add(id);
      return id;
    };

    const allocAttachmentId = () => {
      let id = generateId();
      while (usedAttachmentIds.has(id) || tombstonedAccountAttachmentIds.has(id)) {
        id = generateId();
      }
      usedAttachmentIds.add(id);
      return id;
    };

    const cleanupWrittenBlobs = async () => {
      if (!attachments) return;
      for (const id of writtenBlobIds) {
        try {
          await attachments.delete(id);
        } catch {}
      }
      writtenBlobIds.length = 0;
    };

    const blobsIdentical = async (a, b) => {
      const sameType = !a.type || !b.type || a.type === b.type;
      if (!sameType) return false;
      const aBytes = new Uint8Array(await a.arrayBuffer());
      const bBytes = new Uint8Array(await b.arrayBuffer());
      return bytesEqual(aBytes, bBytes);
    };

    const prevKnownProj = existingState?.knownProjects ?? new Map();
    const prevKnownTask = existingState?.knownTasks ?? new Map();

    // 1. Process device projects
    for (const p of store.projects) {
      const rp = knownProjects.get(p.id);
      const localRow = projectToWrite(p, 0, { deleted: false });
      if (!rp && !knownTasks.has(p.id)) {
        // Device-only project: keep its ID and seed live!
        maxProjPos += 1;
        localExtraProjects.set(p.id, {
          id: p.id,
          name: p.name,
          position: maxProjPos,
          deleted: false,
        });
        existingNamesLower.add(p.name.trim().toLocaleLowerCase());
        usedIds.add(p.id);
        nextOutboxEntries.push({ table: "projects", id: p.id, rev: generateId() });
      } else if (rp && !rp.deleted && rowContentsEqual("projects", localRow, rp)) {
        // Identical live project payload -> collapse cleanly.
      } else if (
        rp &&
        prevKnownProj.has(p.id) &&
        prevKnownProj.get(p.id).user_id === session.userId &&
        rowContentsEqual("projects", localRow, prevKnownProj.get(p.id)) &&
        compareTimestamps(prevKnownProj.get(p.id).updated_at, rp.updated_at) <= 0
      ) {
        // Comparable server version from the same account -> newer server version wins.
      } else {
        // Chief decision #1: account keeps the ID; device version kept as a copy
        // with a fresh ID and " (this device)" appended to its name.
        const copyId = allocId();
        const copyName = uniqueCopyProjectName(p.name, existingNamesLower);
        maxProjPos += 1;
        localExtraProjects.set(copyId, {
          id: copyId,
          name: copyName,
          position: maxProjPos,
          deleted: false,
        });
        nextOutboxEntries.push({ table: "projects", id: copyId, rev: generateId() });
        // If the original project ID on account is deleted or is actually a task (cross-kind),
        // reparent device tasks from that project into the live copy!
        if (!rp || rp.deleted) {
          reparentMap.set(p.id, copyId);
        }
      }
    }

    // 2. Process device tasks & resolve attachment collisions (B-O-07)
    try {
      const prepareTaskAttachments = async (atts) => {
        const out = [];
        for (const att of atts || []) {
          if (!isSessionCurrent(session)) return null;
          if (usedAttachmentIds.has(att.id)) {
            // Live-task collision: todo-projects requires unique attachment IDs across live tasks.
            // Copy local bytes to a fresh ID, or fall back to remote.downloadBlob(att.id) when local bytes are missing.
            const localBlob = attachments ? await attachments.get(att.id) : null;
            if (!isSessionCurrent(session)) return null;
            let sourceBlob = localBlob;
            if (localBlob) {
              if (liveAccountAttachmentIds.has(att.id)) {
                const remoteBlob = await session.remote.downloadBlob(att.id);
                if (!isSessionCurrent(session)) return null;
                if (remoteBlob && !(await blobsIdentical(localBlob, remoteBlob))) {
                  staleLocalReplacements.push({ id: att.id, remoteBlob });
                }
              }
            } else {
              sourceBlob = await session.remote.downloadBlob(att.id);
              if (!isSessionCurrent(session)) return null;
              if (!sourceBlob) {
                throw new SyncError("missing_blob", "Image missing on this device");
              }
            }
            if (!attachments) {
              throw new SyncError("missing_blob", "Image missing on this device");
            }
            const freshAttId = allocAttachmentId();
            await attachments.put(freshAttId, sourceBlob);
            writtenBlobIds.push(freshAttId);
            if (!isSessionCurrent(session)) return null;
            out.push({ ...clone(att), id: freshAttId });
            nextPendingUploads.add(freshAttId);
          } else {
            // Not referenced by any live task yet: check if remote already holds bytes at att.id
            // (e.g. from a tombstoned task or prior upload). Keep original ID when bytes are identical
            // or local bytes are missing and remote has the blob; remap only on differing bytes.
            const remoteHas =
              tombstonedAccountAttachmentIds.has(att.id) ||
              (await session.remote.hasBlob(att.id));
            if (!isSessionCurrent(session)) return null;
            if (remoteHas) {
              const localBlob = attachments ? await attachments.get(att.id) : null;
              if (!isSessionCurrent(session)) return null;
              const remoteBlob = await session.remote.downloadBlob(att.id);
              if (!isSessionCurrent(session)) return null;
              if (localBlob && remoteBlob && !(await blobsIdentical(localBlob, remoteBlob))) {
                if (!attachments) {
                  throw new SyncError("missing_blob", "Image missing on this device");
                }
                const freshAttId = allocAttachmentId();
                await attachments.put(freshAttId, localBlob);
                writtenBlobIds.push(freshAttId);
                if (!isSessionCurrent(session)) return null;
                out.push({ ...clone(att), id: freshAttId });
                nextPendingUploads.add(freshAttId);
              } else {
                usedAttachmentIds.add(att.id);
                out.push(clone(att));
                nextPendingUploads.add(att.id);
              }
            } else {
              usedAttachmentIds.add(att.id);
              out.push(clone(att));
              nextPendingUploads.add(att.id);
            }
          }
        }
        return out;
      };

      for (const p of store.projects) {
        const targetProjectId = reparentMap.get(p.id) ?? p.id;
        for (const t of p.todos || []) {
          if (!isSessionCurrent(session)) {
            await cleanupWrittenBlobs();
            return;
          }
          const rt = knownTasks.get(t.id);
          const localRow = taskToWrite(t, p.id, 0, { deleted: false });

          if (!rt && !knownProjects.has(t.id)) {
            // Device-only task: keep ID, put in targetProjectId, seed live!
            const pos = (maxTaskPosByProj.get(targetProjectId) ?? -1) + 1;
            maxTaskPosByProj.set(targetProjectId, pos);
            usedIds.add(t.id);
            const nextAtts = await prepareTaskAttachments(t.attachments);
            if (nextAtts === null) {
              await cleanupWrittenBlobs();
              return;
            }
            localExtraTasks.set(t.id, {
              ...taskToWrite(t, targetProjectId, pos, { deleted: false }),
              attachments: nextAtts,
            });
            nextOutboxEntries.push({ table: "tasks", id: t.id, rev: generateId() });
          } else if (rt && !rt.deleted && rowContentsEqual("tasks", localRow, rt)) {
            // Identical live task payload -> collapse cleanly.
          } else if (
            rt &&
            prevKnownTask.has(t.id) &&
            prevKnownTask.get(t.id).user_id === session.userId &&
            rowContentsEqual("tasks", localRow, prevKnownTask.get(t.id)) &&
            compareTimestamps(prevKnownTask.get(t.id).updated_at, rt.updated_at) <= 0
          ) {
            // Comparable server version from the same account -> newer server version wins.
          } else {
            // Chief decision #1: account keeps the ID; device version kept as a copy
            // with a fresh ID, staying in its project (or reparented copy if parent deleted).
            const copyId = allocId();
            const pos = (maxTaskPosByProj.get(targetProjectId) ?? -1) + 1;
            maxTaskPosByProj.set(targetProjectId, pos);
            const nextAtts = await prepareTaskAttachments(t.attachments);
            if (nextAtts === null) {
              await cleanupWrittenBlobs();
              return;
            }
            localExtraTasks.set(copyId, {
              ...taskToWrite(t, targetProjectId, pos, { deleted: false }),
              id: copyId,
              attachments: nextAtts,
            });
            nextOutboxEntries.push({ table: "tasks", id: copyId, rev: generateId() });
          }
        }
      }

      if (!isSessionCurrent(session)) {
        await cleanupWrittenBlobs();
        return;
      }

      await withWriteLock(() => {
        if (!isSessionCurrent(session)) return;
        const projMap = new Map(knownProjects);
        for (const [id, row] of localExtraProjects.entries()) {
          projMap.set(id, { ...row, user_id: session.userId });
        }
        const taskMap = new Map(knownTasks);
        for (const [id, row] of localExtraTasks.entries()) {
          taskMap.set(id, { ...row, user_id: session.userId });
        }

        const orphanParentIds = new Set();
        for (const task of taskMap.values()) {
          if (task.deleted) continue;
          const parent = projMap.get(task.project_id);
          if (!parent || parent.deleted) orphanParentIds.add(task.project_id);
        }

        const materialized = materializeProjectedLedger({
          projMap,
          taskMap,
          restoredParentIds: orphanParentIds,
          localProjects: store.projects,
          placeholderDefaultId: null,
          generateId,
        });

        for (const restored of materialized.restoredProjects) {
          if (!nextOutboxEntries.some((e) => e.table === "projects" && e.id === restored.id)) {
            nextOutboxEntries.push({
              table: "projects",
              id: restored.id,
              rev: generateId(),
            });
          }
        }

        const boundOutbox = {
          version: 1,
          owner: session.userId,
          entries: nextOutboxEntries,
          pendingUploads: [...nextPendingUploads],
        };
        if (!writeOutbox(storage, boundOutbox)) {
          throw new SyncError("storage", "Could not save sync progress");
        }

        store.applyRemote(materialized.projects, { dismissUndo: true, unblock: true });

        const nextState = createEmptySyncState(session.userId);
        nextState.linked = true;
        nextState.cursors = cursors;
        nextState.knownProjects = knownProjects;
        nextState.knownTasks = knownTasks;
        nextState.positions = materialized.positions;
        nextState.placeholderDefaultId = materialized.placeholderDefaultId;
        nextState.lastFullReconcileAt = nowMs();
        if (!writeSyncState(storage, nextState)) {
          throw new SyncError("storage", "Could not save sync progress");
        }
        try {
          onApplied({ changed: true });
        } catch {}
      });

      if (!isSessionCurrent(session)) {
        await cleanupWrittenBlobs();
        return;
      }

      // Now that the combined ledger is committed, replace any colliding local blob at the
      // account's original attachment ID so the account task renders its own bytes (not device bytes).
      if (attachments && staleLocalReplacements.length > 0) {
        for (const { id, remoteBlob } of staleLocalReplacements) {
          if (!isSessionCurrent(session)) break;
          await attachments.put(id, remoteBlob);
          if (!isSessionCurrent(session)) {
            try {
              await attachments.delete(id);
            } catch {}
            break;
          }
        }
      }
    } catch (err) {
      await cleanupWrittenBlobs();
      throw err;
    }
  }

  async function resolveMerge(choice, expectedRevision) {
    if (!pendingMerge || !activeSession) {
      throw new SyncError("conflict", "No merge decision is currently pending.");
    }
    const session = activeSession;
    const req = pendingMerge;

    if (choice === "cancel") {
      if (expectedRevision !== undefined && expectedRevision !== req.revision) {
        return { applied: false, stale: true, mergeRequest: req };
      }
      emitMergeNeeded(null);
      stop();
      return { applied: false, cancelled: true };
    }

    if (req.kind === "account-switch") {
      // R2-B-03: Reject unsupported choices ("combine", "use-account", etc.) and
      // require a non-empty expectedRevision before wiping previous owner's data.
      if (choice !== "use-new-account") {
        throw new SyncError("invalid_data", `Unsupported account-switch choice: ${choice}`);
      }
      if (typeof expectedRevision !== "string" || !expectedRevision.trim()) {
        throw new SyncError(
          "invalid_data",
          "Account-switch confirmation requires expectedRevision.",
        );
      }
      if (expectedRevision !== req.revision) {
        return { applied: false, stale: true, mergeRequest: req };
      }
      // B-O-03: Never wipe while an editor or draft is open; defer instead.
      if (isDirty()) {
        setStatus({
          phase: "error",
          waiting: req.unsyncedCount ?? 0,
          reason: "Finish your current edit before switching accounts.",
          lastSyncedAt: null,
        });
        return {
          applied: false,
          deferred: true,
          dirtyDeferred: true,
          mergeRequest: req,
        };
      }

      // R2-B-04: Take write lock, re-check isDirty + revision inside lock, reset outbox & ledger first, delete blobs last.
      const clearRes = await clearPreviousOwnerDeviceData(req.previousOwner, {
        expectedRevision,
        session,
      });
      if (clearRes.status === "cancelled") {
        return { applied: false, cancelled: true };
      }
      if (clearRes.status === "dirty") {
        setStatus({
          phase: "error",
          waiting: req.unsyncedCount ?? 0,
          reason: "Finish your current edit before switching accounts.",
          lastSyncedAt: null,
        });
        return {
          applied: false,
          deferred: true,
          dirtyDeferred: true,
          mergeRequest: req,
        };
      }
      if (clearRes.status === "stale") {
        const oldStateRes = readSyncState(
          storage,
          clearRes.outbox.owner ?? req.previousOwner,
        );
        const oldState = !oldStateRes.corrupt ? oldStateRes.state : null;
        const unsyncedCount = countUnsyncedLocalChanges(
          clearRes.outbox,
          oldState,
          clearRes.localProjects,
        );
        const deviceCounts = {
          projects: clearRes.localProjects.length,
          tasks: clearRes.localProjects.reduce(
            (n, p) => n + (p.todos?.length || 0),
            0,
          ),
          attachments: collectReferencedAttachmentIds(clearRes.localProjects).size,
        };
        const msg =
          unsyncedCount > 0
            ? `This device has data from another account (${unsyncedCount} ${unsyncedCount === 1 ? "change" : "changes"} from the other account ${unsyncedCount === 1 ? "hasn't" : "haven't"} synced).`
            : "This device has data from another account.";
        const updated = {
          ...req,
          unsyncedCount,
          deviceCounts,
          message: msg,
          revision: clearRes.revision,
        };
        emitMergeNeeded(updated);
        return { applied: false, stale: true, mergeRequest: updated };
      }
      if (!isSessionCurrent(session)) return { applied: false, cancelled: true };
      emitMergeNeeded(null);
      await runInitialLeaderHandshake(session);
      return { applied: true };
    }

    // First-sign-in merge: re-check device ledger and server inventory before committing!
    if (choice !== "combine" && choice !== "use-account") {
      throw new SyncError("invalid_data", `Unsupported merge choice: ${choice}`);
    }
    if (expectedRevision !== undefined && expectedRevision !== req.revision) {
      return { applied: false, stale: true, mergeRequest: req };
    }
    if (isDirty()) {
      setStatus({
        phase: "error",
        waiting: 0,
        reason: "Finish your current edit before applying sync changes.",
        lastSyncedAt: null,
      });
      return {
        applied: false,
        deferred: true,
        dirtyDeferred: true,
        mergeRequest: req,
      };
    }

    const outboxRes = readOutbox(storage);
    if (outboxRes.corrupt || !outboxRes.outbox) {
      throw new SyncError("storage", "Sync queue data could not be read.");
    }
    const freshInventory = await pullFullInventory(session);
    if (freshInventory === null || !isSessionCurrent(session)) {
      return { applied: false, cancelled: true };
    }
    const latestRev = computeMergeRevision(
      store.projects,
      outboxRes.outbox,
      freshInventory,
    );
    if (expectedRevision !== undefined && latestRev !== expectedRevision) {
      const stateRes = readSyncState(storage, session.userId);
      const preview = analyzeCombineMerge(
        store.projects,
        freshInventory,
        !stateRes.corrupt ? stateRes.state : null,
      );
      const updated = {
        ...req,
        deviceCounts: preview.deviceCounts,
        accountCounts: preview.accountCounts,
        collisions: preview.collisions,
        revision: latestRev,
        _inventory: freshInventory,
      };
      emitMergeNeeded(updated);
      return { applied: false, stale: true, mergeRequest: updated };
    }

    const stateRes = readSyncState(storage, session.userId);
    if (choice === "use-account") {
      await adoptAccountInventory(session, freshInventory);
    } else {
      await commitCombineMerge(
        session,
        freshInventory,
        !stateRes.corrupt ? stateRes.state : null,
      );
    }
    if (!isSessionCurrent(session)) return { applied: false, cancelled: true };
    emitMergeNeeded(null);
    await finishBindingAndStartSync(session, { full: false });
    return { applied: true };
  }

  // ---- Leadership & lifecycle ----

  function mirrorFollowerStatusFromStorage() {
    if (!activeSession || isLeader) return;
    try {
      const raw = storage.getItem(STATUS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.owner === activeSession.userId) {
        setStatus(
          {
            phase: parsed.phase,
            waiting: parsed.waiting,
            reason: parsed.reason,
            lastSyncedAt: parsed.lastSyncedAt,
          },
          { mirror: false },
        );
      }
    } catch {}
  }

  function startLeaderElection(session) {
    return new Promise((resolveStart) => {
      let settledStart = false;
      const doneStart = () => {
        if (!settledStart) {
          settledStart = true;
          resolveStart();
        }
      };

      const becomeLeader = async () => {
        if (!isSessionCurrent(session) || isConflicted()) {
          doneStart();
          return;
        }
        isLeader = true;
        try {
          await runInitialLeaderHandshake(session);
        } finally {
          doneStart();
        }
      };

      // Chief plan check: no IndexedDB lease fallback. If Web Locks are missing,
      // run sync directly in this tab as leader.
      if (!locks || typeof locks.request !== "function") {
        becomeLeader();
        return;
      }

      const holdLockUntilReleased = () =>
        new Promise((resolveRelease) => {
          leaderRelease = resolveRelease;
          if (!isSessionCurrent(session) || isConflicted()) {
            leaderRelease = null;
            resolveRelease();
          }
        });

      const queueAsFollower = () => {
        if (!isSessionCurrent(session) || isConflicted()) return;
        const controller =
          typeof AbortController !== "undefined" ? new AbortController() : null;
        leaderAbort = controller;
        const opts = controller
          ? { mode: "exclusive", signal: controller.signal }
          : { mode: "exclusive" };
        leaderLockDone = locks
          .request(LEADER_LOCK_NAME, opts, async () => {
            if (!isSessionCurrent(session) || isConflicted()) return;
            leaderAbort = null;
            await becomeLeader();
            await holdLockUntilReleased();
          })
          .catch(() => {
            // AbortError on stop/destroy/conflict is expected.
          });
      };

      // Probe immediately with ifAvailable so start() settles right away for followers
      // without deadlocking, while an uncontested leader runs its initial handshake first.
      leaderLockDone = locks
        .request(
          LEADER_LOCK_NAME,
          { mode: "exclusive", ifAvailable: true },
          async (lock) => {
            if (!isSessionCurrent(session) || isConflicted()) {
              doneStart();
              return;
            }
            if (!lock) {
              // Another tab holds leadership: mirror its status, resolve start(), and queue for takeover.
              isLeader = false;
              mirrorFollowerStatusFromStorage();
              doneStart();
              queueAsFollower();
              return;
            }
            await becomeLeader();
            await holdLockUntilReleased();
          },
        )
        .catch(() => {
          doneStart();
        });
    });
  }

  function attachSchedulerEvents() {
    if (schedulerUnsubs.length > 0) return;

    schedulerUnsubs.push(
      scheduler.on("online", () => {
        if (!activeSession || !isLeader) return;
        resetBackoff();
        if (pendingMerge) return;
        const ledgerRead = readProjects(storage);
        const outboxRes = readOutbox(storage);
        const stateRes = readSyncState(storage, activeSession.userId);
        if (
          isBlocked() ||
          isConflicted() ||
          ledgerRead.blocked ||
          outboxRes.corrupt ||
          stateRes.corrupt ||
          outboxRes.outbox?.owner !== activeSession.userId ||
          !stateRes.state?.linked
        ) {
          runInitialLeaderHandshake(activeSession);
          return;
        }
        // Ensure Realtime subscription & poll are active (e.g. if start() ran while offline),
        // then run full reconciliation on reconnect (Chief plan check).
        finishBindingAndStartSync(activeSession, { full: true });
      }),
    );

    schedulerUnsubs.push(
      scheduler.on("offline", () => {
        if (!activeSession) return;
        clearTimers();
        const waiting = readSafeOutboxWaiting(activeSession.userId);
        setStatus({
          phase: "offline",
          waiting,
          reason: "Offline",
          lastSyncedAt: getLastSyncedAtFor(activeSession.userId),
        });
      }),
    );

    schedulerUnsubs.push(
      scheduler.on("focus", () => {
        if (!activeSession || !isLeader || pendingMerge || !scheduler.isOnline()) return;
        if (retryAt !== null && nowMs() < retryAt) return;
        triggerPass({ full: false });
      }),
    );

    schedulerUnsubs.push(
      scheduler.on("visibilitychange", () => {
        if (!activeSession || !isLeader || pendingMerge || !scheduler.isOnline()) return;
        if (!scheduler.isVisible()) return;
        if (retryAt !== null && nowMs() < retryAt) return;
        triggerPass({ full: false });
      }),
    );

    schedulerUnsubs.push(
      scheduler.on("storage", (event) => {
        handleStorageEvent(event);
      }),
    );
  }

  function handleStorageEvent(event) {
    if (!event || destroyed) return;
    if (event.key === STATUS_KEY) {
      if (activeSession && !isLeader) {
        mirrorFollowerStatusFromStorage();
      }
      return;
    }
    if (event.key === OUTBOX_KEY) {
      if (!activeSession || pendingMerge) return;
      const outboxRes = readOutbox(storage);
      if (outboxRes.corrupt || !outboxRes.outbox) return;
      if (outboxRes.outbox.owner !== activeSession.userId) return;
      const waiting = outboxRes.outbox.entries.length;
      if (!scheduler.isOnline()) {
        setStatus(
          {
            phase: "offline",
            waiting,
            reason: "Offline",
            lastSyncedAt: getLastSyncedAtFor(activeSession.userId),
          },
          { mirror: isLeader },
        );
        return;
      }
      if (isLeader && waiting > 0) {
        setStatus({
          phase: "syncing",
          waiting,
          reason: null,
          lastSyncedAt: getLastSyncedAtFor(activeSession.userId),
        });
        scheduleDebouncedSync();
      }
    }
  }

  // ---- Cross-tab sync write verification (Chief plan check: ledger-sync-applied hash) ----

  function verifyExternalSyncWrite(newValue) {
    if (typeof newValue !== "string") return { verified: false };
    try {
      const appliedRaw = storage.getItem(APPLIED_KEY);
      if (!appliedRaw) return { verified: false };
      const applied = JSON.parse(appliedRaw);
      if (!isPlainObject(applied) || typeof applied.hash !== "string") {
        return { verified: false };
      }
      // Always verify against the current durable ledger so delayed/out-of-order
      // events can never roll a tab back to an earlier revision.
      const currentRaw = storage.getItem(STORAGE_KEY);
      if (typeof currentRaw !== "string") {
        return { verified: false };
      }
      if (applied.hash !== hashLedgerText(currentRaw)) {
        return { verified: false };
      }
      // If event.newValue differs from currentRaw, accept only if event.newValue is
      // stale behind a newer verified sync write (never roll back to newValue).
      const candidateRaw = currentRaw;
      // If signed in, verify owner matches the displayed session.
      if (
        activeSession &&
        applied.owner !== null &&
        applied.owner !== undefined &&
        applied.owner !== activeSession.userId
      ) {
        return { verified: false };
      }
      const parsed = JSON.parse(candidateRaw);
      assertSafeKeys(parsed);
      const projects = normalizeProjects(parsed);
      return { verified: true, projects, raw: candidateRaw };
    } catch {
      return { verified: false };
    }
  }

  function noteObservedLedger(raw) {
    lastObservedLedgerRaw = typeof raw === "string" ? raw : null;
  }

  function onExternalConflict() {
    // Leader must immediately release leadership so a clean writing tab can take over.
    releaseLeadership();
  }

  // ---- On-demand lazy attachment download (AC9, Scenario 32) ----

  function findAttachmentMetaInLedger(attId) {
    for (const p of store.projects) {
      for (const t of p.todos || []) {
        for (const att of t.attachments || []) {
          if (att.id === attId) return att;
        }
      }
    }
    return null;
  }

  async function ensureAttachment(id) {
    if (typeof id !== "string" || !id.trim()) return null;
    const meta = findAttachmentMetaInLedger(id);
    if (!meta) return null;

    // 1. Local bytes first.
    if (attachments) {
      const local = await attachments.get(id);
      if (local) return local;
    }

    // 2. Only a linked active session can download.
    const session = activeSession;
    if (!session || pendingMerge) return null;
    const outboxRes = readOutbox(storage);
    if (outboxRes.corrupt || !outboxRes.outbox || outboxRes.outbox.owner !== session.userId) {
      return null;
    }

    if (!scheduler.isOnline()) {
      throw new SyncError("offline", "Offline");
    }

    // 3. Coalesce concurrent misses by (session generation, id).
    const key = `${session.generation}:${id}`;
    if (inFlightDownloads.has(key)) {
      return inFlightDownloads.get(key);
    }

    const promise = (async () => {
      try {
        const blob = await session.remote.downloadBlob(id);
        // Recheck session generation, ownership, and reference before persisting.
        if (!isSessionCurrent(session)) return null;
        const freshMeta = findAttachmentMetaInLedger(id);
        if (!freshMeta) return null;
        if (blob === null || blob === undefined) return null;

        // Validate downloaded blob type and size against metadata.
        const blobType = blob.type || "";
        if (
          blobType &&
          (!ALLOWED_ATTACHMENT_TYPES.has(blobType) || blobType !== freshMeta.type)
        ) {
          throw new SyncError("invalid_data", "Downloaded image type does not match metadata.");
        }
        if (
          typeof blob.size !== "number" ||
          (freshMeta.size > 0 && blob.size !== freshMeta.size)
        ) {
          throw new SyncError("invalid_data", "Downloaded image size does not match metadata.");
        }

        if (attachments) {
          await attachments.put(id, blob);
          // B-O-05: Re-check session after put and delete blob if the session went stale.
          if (!isSessionCurrent(session)) {
            try {
              await attachments.delete(id);
            } catch {}
            return null;
          }
        }
        if (!isSessionCurrent(session)) return null;
        return blob;
      } finally {
        inFlightDownloads.delete(key);
      }
    })();

    inFlightDownloads.set(key, promise);
    return promise;
  }

  // ---- Protected attachment IDs & ambiguity check ----

  function getEngineProtectedAttachmentIds() {
    const fromOutbox = readOutboxProtectedAttachmentIds(storage);
    if (fromOutbox === null) return null; // Corrupt outbox -> GC must skip!
    if (activeSession) {
      const stateRes = readSyncState(storage, activeSession.userId);
      if (stateRes.corrupt) return null;
    }
    const merged = new Set(fromOutbox);
    for (const id of inFlightUploads) merged.add(id);
    if (store?.undoProjects) {
      for (const id of collectReferencedAttachmentIds(store.undoProjects)) {
        merged.add(id);
      }
    }
    const hostIds = getProtectedAttachmentIds?.();
    if (hostIds) {
      for (const id of hostIds) merged.add(id);
    }
    return merged;
  }

  function isAmbiguousAttachmentId(id) {
    // Check if id is referenced in current ledger, Undo snapshot, outbox, pending uploads, or known server tasks.
    if (collectReferencedAttachmentIds(store.projects).has(id)) return true;
    if (store?.undoProjects && collectReferencedAttachmentIds(store.undoProjects).has(id)) {
      return true;
    }
    const protectedIds = readOutboxProtectedAttachmentIds(storage);
    if (protectedIds && protectedIds.has(id)) return true;
    if (inFlightUploads.has(id)) return true;
    const owner = activeSession?.userId ?? readOutbox(storage).outbox?.owner;
    if (owner) {
      const stateRes = readSyncState(storage, owner);
      if (!stateRes.corrupt && stateRes.state) {
        for (const t of stateRes.state.knownTasks.values()) {
          if ((t.attachments || []).some((a) => a.id === id)) return true;
        }
      }
    }
    return false;
  }

  // ---- Start / Stop / Destroy ----

  async function start({ userId, remote } = {}) {
    if (destroyed) {
      throw new SyncError("conflict", "Sync engine has been destroyed.");
    }
    if (typeof userId !== "string" || !userId.trim()) {
      throw new SyncError("invalid_data", "start() requires a valid userId.");
    }
    if (!remote || remote.userId !== userId) {
      throw new SyncError(
        "access_denied",
        "Remote adapter userId does not match the requested session userId.",
      );
    }

    // Tear down any prior session first and wait for our own prior leader lock release.
    const prevLockDone = leaderLockDone;
    stop();

    generation += 1;
    const session = { userId, remote, generation };
    activeSession = session;
    hadAmbiguousPush = false;
    resetBackoff();
    attachSchedulerEvents();

    await prevLockDone;
    if (!isSessionCurrent(session)) return;

    await startLeaderElection(session);
  }

  function stop() {
    generation += 1;
    activeSession = null;
    activePass = null;
    hadAmbiguousPush = false;
    rerunRequested = false;
    rerunFull = false;
    resetBackoff();
    releaseLeadership();
    if (pendingMerge !== null) {
      emitMergeNeeded(null);
    }
    setStatus(
      { phase: "idle", waiting: 0, reason: null, lastSyncedAt: null },
      { mirror: false },
    );
  }

  function destroy() {
    stop();
    destroyed = true;
    while (schedulerUnsubs.length > 0) {
      const unsub = schedulerUnsubs.pop();
      try {
        unsub();
      } catch {}
    }
  }

  async function signOutAndClearLocalData() {
    if (isDirty()) return { cleared: false, deferred: true };
    const oldOwner = activeSession?.userId ?? readOutbox(storage).outbox?.owner ?? null;
    stop();
    const res = await clearPreviousOwnerDeviceData(oldOwner);
    return {
      cleared: res.status === "cleared",
      deferred: res.status === "dirty",
    };
  }

  return {
    start,
    stop,
    destroy,
    signOutAndClearLocalData,
    syncNow() {
      if (!activeSession || !isLeader || pendingMerge) return Promise.resolve();
      resetBackoff();
      const ledgerRead = readProjects(storage);
      const outboxRes = readOutbox(storage);
      const stateRes = readSyncState(storage, activeSession.userId);
      if (
        isBlocked() ||
        isConflicted() ||
        ledgerRead.blocked ||
        outboxRes.corrupt ||
        stateRes.corrupt ||
        outboxRes.outbox?.owner !== activeSession.userId ||
        !stateRes.state?.linked
      ) {
        return runInitialLeaderHandshake(activeSession);
      }
      if (!unsubscribeRemote && typeof activeSession.remote.subscribe === "function") {
        return finishBindingAndStartSync(activeSession, { full: false });
      }
      return triggerPass({ full: false, force: true });
    },
    whenIdle() {
      return activePass && activePass.session === activeSession
        ? activePass.promise.then(() => {})
        : Promise.resolve();
    },
    getStatus() {
      return currentStatus;
    },
    onStatus(cb) {
      statusListeners.add(cb);
      return () => statusListeners.delete(cb);
    },
    getPendingMerge() {
      return pendingMerge;
    },
    onMergeNeeded(cb) {
      mergeListeners.add(cb);
      return () => mergeListeners.delete(cb);
    },
    resolveMerge,
    ensureAttachment,
    getIsLeader() {
      return isLeader;
    },
    getActiveUserId() {
      return activeSession?.userId ?? null;
    },
    getLinkedOwner() {
      const { outbox, corrupt } = readOutbox(storage);
      return !corrupt && outbox ? outbox.owner : null;
    },
    persistLocalLedger,
    persistSyncLedger,
    verifyExternalSyncWrite,
    noteObservedLedger,
    onExternalConflict,
    getProtectedAttachmentIds: getEngineProtectedAttachmentIds,
    isAmbiguousAttachmentId,
    withWriteLock,
  };
}
