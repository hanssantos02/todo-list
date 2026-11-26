import { isValidDate } from "./todo.js";

export const STORAGE_KEY = "todo-projects";
const storageKey = STORAGE_KEY;
const maxV1BackupBytes = 5 * 1024 * 1024;
const maxV2BackupBytes = 150 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_TASK = 10;
export const MAX_BACKUP_V1_BYTES = maxV1BackupBytes;
export const MAX_BACKUP_V2_BYTES = maxV2BackupBytes;
const allowedAttachmentTypes = new Set([
  "image/webp",
  "image/jpeg",
  "image/png",
]);
const dangerousKeys = new Set(["__proto__", "prototype", "constructor"]);
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;

export function assertSafeKeys(value) {
  if (!value || typeof value !== "object") return;
  for (const key of Object.keys(value)) {
    if (dangerousKeys.has(key))
      throw new Error("Backup contains an unsafe field.");
    assertSafeKeys(value[key]);
  }
}

export function encodeBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function decodeBase64(text) {
  if (
    typeof text !== "string" ||
    text.length === 0 ||
    text.length % 4 !== 0 ||
    !base64Pattern.test(text)
  ) {
    throw new Error("Backup contains corrupt image data.");
  }
  let binary;
  try {
    binary = atob(text);
  } catch {
    throw new Error("Backup contains corrupt image data.");
  }
  if (binary.length === 0) {
    throw new Error("Backup contains corrupt image data.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const record = (item) =>
  Boolean(item) && typeof item === "object" && !Array.isArray(item);

function normalizeAttachments(value, attachmentIds, { strict = false } = {}) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    if (strict) throw new Error("Task attachments must be a list.");
    return [];
  }
  if (strict && value.length > MAX_ATTACHMENTS_PER_TASK) {
    throw new Error(
      `A task can have at most ${MAX_ATTACHMENTS_PER_TASK} images.`,
    );
  }
  const result = [];
  for (const item of value) {
    if (!strict && result.length >= MAX_ATTACHMENTS_PER_TASK) break;
    if (!record(item)) {
      if (strict) throw new Error("Each attachment must be an object.");
      continue;
    }
    if (
      typeof item.id !== "string" ||
      !item.id.trim() ||
      attachmentIds.has(item.id)
    ) {
      if (strict)
        throw new Error("Attachment IDs must be unique text values.");
      continue;
    }
    if (
      typeof item.type !== "string" ||
      !allowedAttachmentTypes.has(item.type)
    ) {
      if (strict)
        throw new Error("Attachment type must be WebP, JPEG, or PNG.");
      continue;
    }
    if (
      !Number.isInteger(item.width) ||
      item.width <= 0 ||
      !Number.isInteger(item.height) ||
      item.height <= 0
    ) {
      if (strict)
        throw new Error("Attachment dimensions must be positive integers.");
      continue;
    }
    if (!Number.isInteger(item.size) || item.size < 0) {
      if (strict)
        throw new Error("Attachment size must be a non-negative integer.");
      continue;
    }
    if (typeof item.name !== "string") {
      if (strict) throw new Error("Attachment name must be text.");
      continue;
    }
    if (strict && item.name.length > 120) {
      throw new Error("Attachment name must be 120 characters or fewer.");
    }
    if (typeof item.createdAt !== "string") {
      if (strict) throw new Error("Attachment creation date must be text.");
      continue;
    }
    if (
      (strict && item.createdAt === "") ||
      (item.createdAt !== "" && !Number.isFinite(Date.parse(item.createdAt)))
    ) {
      if (strict)
        throw new Error("Backup contains an invalid attachment creation date.");
      continue;
    }
    attachmentIds.add(item.id);
    result.push({
      id: item.id,
      type: item.type,
      width: item.width,
      height: item.height,
      size: item.size,
      name: item.name.slice(0, 120),
      createdAt: item.createdAt,
    });
  }
  return result;
}

export function normalizeProjects(value, { strict = false, limited = false } = {}) {
  if (!Array.isArray(value)) throw new Error("Projects must be a list.");
  const ids = new Set();
  const attachmentIds = new Set();
  let taskCount = 0;
  const id = (value) => {
    if (typeof value !== "string" || !value.trim() || ids.has(value))
      throw new Error("Project and task IDs must be unique text values.");
    ids.add(value);
    return value;
  };
  const text = (value, fallback, label) => {
    if (value === undefined) return fallback;
    if (typeof value !== "string") throw new Error(`${label} must be text.`);
    return value;
  };
  return value.map((project) => {
    if (
      !record(project) ||
      typeof project.name !== "string" ||
      !project.name.trim() ||
      !Array.isArray(project.todos)
    ) {
      throw new Error("Each project needs an ID, name, and task list.");
    }
    const projectId = id(project.id);
    const todos = project.todos.map((todo) => {
      taskCount += 1;
      if (limited && taskCount > 10000)
        throw new Error("A backup can contain at most 10,000 tasks.");
      if (!record(todo) || typeof todo.title !== "string" || !todo.title.trim())
        throw new Error("Each task needs an ID and title.");
      const taskId = id(todo.id);
      const description = text(todo.description, "", "Task description");
      const dueDate = text(todo.dueDate, "", "Due date");
      const priority = text(todo.priority, "medium", "Priority");
      const createdAt = text(todo.createdAt, "", "Creation date");
      if (todo.completed !== undefined && typeof todo.completed !== "boolean")
        throw new Error("Completion state must be true or false.");
      if (!["low", "medium", "high"].includes(priority))
        throw new Error("Priority must be low, medium, or high.");
      if (strict && dueDate !== "" && !isValidDate(dueDate))
        throw new Error("Backup contains an invalid due date.");
      if (strict && createdAt !== "" && !Number.isFinite(Date.parse(createdAt)))
        throw new Error("Backup contains an invalid creation date.");
      const attachments = normalizeAttachments(
        todo.attachments,
        attachmentIds,
        { strict },
      );
      return {
        id: taskId,
        title: todo.title,
        description,
        dueDate,
        priority,
        completed: todo.completed ?? false,
        createdAt,
        attachments,
      };
    });
    return { id: projectId, name: project.name, todos };
  });
}

function collectAttachmentIds(projects) {
  const ids = [];
  for (const project of projects) {
    for (const todo of project.todos) {
      for (const att of todo.attachments || []) {
        ids.push(att.id);
      }
    }
  }
  return ids;
}

export function readProjects(storage) {
  let raw = null;
  try {
    const target = storage ?? globalThis.localStorage;
    raw = target.getItem(storageKey);
    if (raw === null) return { projects: [], error: null, raw, blocked: false };
    const parsed = JSON.parse(raw);
    assertSafeKeys(parsed);
    return {
      projects: normalizeProjects(parsed),
      error: null,
      raw,
      blocked: false,
    };
  } catch (error) {
    return {
      projects: [],
      error: `Ledger could not read saved data. Your original data has been kept. ${error.message}`,
      raw,
      blocked: true,
    };
  }
}

export function saveProjects(projects, storage) {
  try {
    if (!Array.isArray(projects)) return false;
    (storage ?? globalThis.localStorage).setItem(
      storageKey,
      JSON.stringify(projects),
    );
    return true;
  } catch {
    return false;
  }
}

export function loadProjects(storage) {
  return readProjects(storage).projects;
}

export function exportBackup(projects, files = {}) {
  return JSON.stringify(
    {
      format: "ledger",
      version: 2,
      exportedAt: new Date().toISOString(),
      projects,
      files,
    },
    null,
    2,
  );
}

export function parseBackupBundle(text) {
  if (typeof text !== "string") throw new Error("Choose a JSON backup file.");
  if (text.length > maxV2BackupBytes)
    throw new Error("Backup must be 150 MB or smaller.");
  const byteLength = new TextEncoder().encode(text).byteLength;
  if (byteLength > maxV2BackupBytes)
    throw new Error("Backup must be 150 MB or smaller.");
  if (byteLength > maxV1BackupBytes && !text.trimStart().startsWith("{"))
    throw new Error("Backup must be 5 MB or smaller.");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("This file is not valid JSON.");
  }
  assertSafeKeys(parsed);
  if (Array.isArray(parsed)) {
    if (byteLength > maxV1BackupBytes)
      throw new Error("Backup must be 5 MB or smaller.");
    const projects = normalizeProjects(parsed, { strict: true, limited: true });
    return {
      version: 0,
      projects,
      files: {},
      missingIds: collectAttachmentIds(projects),
    };
  }
  if (
    !record(parsed) ||
    parsed.format !== "ledger" ||
    (parsed.version !== 1 && parsed.version !== 2)
  ) {
    throw new Error("This backup format or version is not supported.");
  }
  if (parsed.version === 1) {
    if (byteLength > maxV1BackupBytes)
      throw new Error("Backup must be 5 MB or smaller.");
    const projects = normalizeProjects(parsed.projects, {
      strict: true,
      limited: true,
    });
    return {
      version: 1,
      projects,
      files: {},
      missingIds: collectAttachmentIds(projects),
    };
  }
  const projects = normalizeProjects(parsed.projects, {
    strict: true,
    limited: true,
  });
  if (!record(parsed.files)) {
    throw new Error("Backup files section must be an object.");
  }
  const referencedList = collectAttachmentIds(projects);
  const referencedSet = new Set(referencedList);
  const files = {};
  for (const [fileId, entry] of Object.entries(parsed.files)) {
    if (!referencedSet.has(fileId)) {
      throw new Error("Backup contains an unreferenced image file.");
    }
    if (!record(entry)) {
      throw new Error("Backup contains an invalid image entry.");
    }
    if (
      typeof entry.type !== "string" ||
      !allowedAttachmentTypes.has(entry.type)
    ) {
      throw new Error("Backup contains an unsupported image type.");
    }
    const bytes = decodeBase64(entry.data);
    files[fileId] = { type: entry.type, data: entry.data, bytes };
  }
  const missingIds = referencedList.filter((id) => !Object.hasOwn(files, id));
  return { version: 2, projects, files, missingIds };
}

export function parseBackup(text) {
  return parseBackupBundle(text).projects;
}
