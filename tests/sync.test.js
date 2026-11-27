import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { createStore } from "../src/store.js";
import {
  STORAGE_KEY,
  encodeBase64,
  exportBackup,
  parseBackupBundle,
  readProjects,
  saveProjects,
} from "../src/storage.js";
import {
  createProject,
  addTodoToProject,
  removeTodoFromProject,
  removeProject,
  renameProject,
  moveTodo,
} from "../src/project.js";
import { createTodo, updateTodo, toggleComplete } from "../src/todo.js";
import {
  DEFAULT_GC_GRACE_MS,
  createAttachmentStore,
  createMemoryBackend,
  garbageCollectAttachments,
} from "../src/attachments.js";
import { mountApp } from "../src/app.js";
import {
  APPLIED_KEY,
  LEDGER_HASH_KEY,
  OUTBOX_KEY,
  PULL_OVERLAP_MS,
  STATE_KEY_PREFIX,
  STATUS_KEY,
  WRITE_LOCK_NAME,
  SyncError,
  addOneMicrosecond,
  canonicalizeTimestamp,
  compareKey,
  compareTimestamps,
  compareUtf8,
  createSyncEngine,
  domainProjectsEqual,
  hashLedgerText,
  prepareImportAttachments,
  readOutbox,
  readOutboxProtectedAttachmentIds,
  rowContentsEqual,
  rowPayloadsEqual,
} from "../src/sync.js";
import {
  createFakeClock,
  createMemoryServer,
} from "../src/sync-remote-memory.js";

const templateHtml = readFileSync(
  new URL("../src/template.html", import.meta.url),
  "utf8",
);

const flushMicrotasks = async (turns = 16) => {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
};

function createFakeScheduler(startMs = Date.parse("2026-11-26T10:00:00.000Z")) {
  let currentMs = startMs;
  let online = true;
  let visible = true;
  let nextTimerId = 1;
  const timers = new Map(); // id -> { runAt, fn }
  const listeners = new Map(); // event -> Set<fn>

  const scheduler = {
    now: () => currentMs,
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { runAt: currentMs + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    isOnline: () => online,
    isVisible: () => visible,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    // Test helpers
    setOnline(value, { emit = true } = {}) {
      const next = Boolean(value);
      const changed = next !== online;
      online = next;
      if (emit && changed) {
        scheduler.emit(online ? "online" : "offline");
      }
    },
    setVisible(value, { emit = true } = {}) {
      visible = Boolean(value);
      if (emit) scheduler.emit("visibilitychange");
    },
    emit(event, payload) {
      for (const fn of [...(listeners.get(event) || [])]) {
        fn(payload);
      }
    },
    async advanceBy(ms) {
      const target = currentMs + ms;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.runAt <= target && (!earliest || entry.runAt < earliest.runAt)) {
            earliest = entry;
            earliestId = id;
          }
        }
        if (!earliest) break;
        timers.delete(earliestId);
        currentMs = earliest.runAt;
        earliest.fn();
        await flushMicrotasks();
      }
      currentMs = target;
      await flushMicrotasks();
    },
    setTime(ms) {
      currentMs = ms;
    },
    pendingCount() {
      return timers.size;
    },
  };
  return scheduler;
}

function createFakeStorage(initialMap = {}) {
  const map = new Map(Object.entries(initialMap));
  const failRules = new Map();
  let failAllSets = false;
  const peers = new Set();

  function notifyPeers(key, oldValue, newValue, source) {
    for (const peer of peers) {
      if (peer === source) continue;
      peer({ key, oldValue, newValue });
    }
  }

  function makeView(peerCb = null) {
    if (peerCb) peers.add(peerCb);
    return {
      getItem(key) {
        return map.has(key) ? map.get(key) : null;
      },
      setItem(key, value) {
        if (failAllSets) throw new Error("QuotaExceededError");
        const q = failRules.get(key);
        if (q && q.length > 0) {
          throw q.shift();
        }
        const str = String(value);
        const oldValue = map.has(key) ? map.get(key) : null;
        map.set(key, str);
        notifyPeers(key, oldValue, str, peerCb);
      },
      removeItem(key) {
        const oldValue = map.has(key) ? map.get(key) : null;
        map.delete(key);
        notifyPeers(key, oldValue, null, peerCb);
      },
      clear() {
        map.clear();
        notifyPeers(null, null, null, peerCb);
      },
      snapshot() {
        return Object.fromEntries(map.entries());
      },
      failNextSet(key, err = new Error("QuotaExceededError")) {
        if (!failRules.has(key)) failRules.set(key, []);
        failRules.get(key).push(err);
      },
      setFailAll(flag) {
        failAllSets = Boolean(flag);
      },
      detach() {
        if (peerCb) peers.delete(peerCb);
      },
    };
  }

  const primary = makeView();
  primary.makePeer = makeView;
  return primary;
}

function createFakeLocks() {
  const held = new Map(); // name -> { queue: Array }

  function getBucket(name) {
    if (!held.has(name)) held.set(name, { active: false, queue: [] });
    return held.get(name);
  }

  function pump(name) {
    const bucket = getBucket(name);
    if (bucket.active) return;
    while (bucket.queue.length > 0) {
      const next = bucket.queue.shift();
      if (next.aborted) continue;
      bucket.active = true;
      next.run().finally(() => {
        bucket.active = false;
        pump(name);
      });
      return;
    }
  }

  return {
    request(name, optionsOrCallback, maybeCallback) {
      const hasOptions = typeof optionsOrCallback === "object" && optionsOrCallback !== null;
      const options = hasOptions ? optionsOrCallback : {};
      const callback = hasOptions ? maybeCallback : optionsOrCallback;
      const bucket = getBucket(name);

      if (options.ifAvailable) {
        if (bucket.active) {
          return Promise.resolve().then(() => callback(null));
        }
        bucket.active = true;
        return Promise.resolve()
          .then(() => callback({ name, mode: options.mode || "exclusive" }))
          .finally(() => {
            bucket.active = false;
            pump(name);
          });
      }

      if (options.signal?.aborted) {
        const err = new Error("Lock request aborted");
        err.name = "AbortError";
        return Promise.reject(err);
      }

      return new Promise((resolve, reject) => {
        const entry = {
          aborted: false,
          run: () =>
            Promise.resolve()
              .then(() => callback({ name, mode: options.mode || "exclusive" }))
              .then(resolve, reject),
        };
        if (options.signal) {
          options.signal.addEventListener(
            "abort",
            () => {
              if (!entry.aborted) {
                entry.aborted = true;
                const err = new Error("Lock request aborted");
                err.name = "AbortError";
                reject(err);
              }
            },
            { once: true },
          );
        }
        bucket.queue.push(entry);
        pump(name);
      });
    },
    isHeld(name) {
      return Boolean(held.get(name)?.active);
    },
  };
}

function makeAttachmentMeta(id, bytes, overrides = {}) {
  return {
    id,
    type: "image/webp",
    width: 800,
    height: 600,
    size: bytes.length,
    name: `${id}.webp`,
    createdAt: "2026-11-26T10:00:00.000Z",
    ...overrides,
  };
}

function createDevice({
  server,
  userId = "user-a",
  storage = null,
  attachments = null,
  scheduler = null,
  locks = createFakeLocks(),
  initialProjects = undefined,
  pageSize = 100,
  pushBatchSize = 100,
  isDirty = () => false,
  isBlocked = () => false,
  isConflicted = () => false,
  onConflict = () => {},
} = {}) {
  const sched = scheduler ?? createFakeScheduler();
  const stor =
    storage ??
    createFakeStorage(
      initialProjects !== undefined
        ? {
            [STORAGE_KEY]:
              typeof initialProjects === "string"
                ? initialProjects
                : JSON.stringify(initialProjects),
          }
        : {},
    );
  const attBackend = attachments ? null : createMemoryBackend({ now: () => new Date(sched.now()) });
  const attStore = attachments ?? createAttachmentStore({ backend: attBackend });

  const initial = readProjects(stor);
  let engine = null;
  const store = createStore(initial.projects, {
    blocked: initial.blocked,
    save: (projects, meta) => {
      if (engine) {
        if (meta?.origin === "sync") return engine.persistSyncLedger(projects);
        return engine.persistLocalLedger(projects, meta);
      }
      return saveProjects(projects, stor);
    },
  });

  const statuses = [];
  const merges = [];
  let appliedCount = 0;
  let conflictCount = 0;

  engine = createSyncEngine({
    storage: stor,
    store,
    attachments: attStore,
    scheduler: sched,
    locks,
    pageSize,
    pushBatchSize,
    isDirty,
    isBlocked: () => initial.blocked || isBlocked(),
    isConflicted: () => conflictCount > 0 || isConflicted(),
    onConflict: () => {
      conflictCount += 1;
      onConflict();
    },
    onApplied: ({ changed }) => {
      if (changed) appliedCount += 1;
    },
  });
  engine.onStatus((s) => statuses.push(s));
  engine.onMergeNeeded((m) => merges.push(m));

  const remote = server ? server.connect(userId) : null;

  return {
    storage: stor,
    attachments: attStore,
    attBackend,
    scheduler: sched,
    locks,
    store,
    engine,
    remote,
    statuses,
    merges,
    get appliedCount() {
      return appliedCount;
    },
    get conflictCount() {
      return conflictCount;
    },
    async start(customRemote = remote, customUserId = userId) {
      await engine.start({ userId: customUserId, remote: customRemote });
      await flushMicrotasks();
    },
    async syncNow() {
      await engine.syncNow();
      await flushMicrotasks();
    },
    async flushDebounce() {
      await sched.advanceBy(1000);
      await engine.whenIdle();
      await flushMicrotasks();
    },
    destroy() {
      engine.destroy();
    },
  };
}

function mountJsdomTab({
  storage,
  attachments,
  scheduler,
  locks,
  now = () => new Date(scheduler?.now() ?? Date.parse("2026-11-26T10:00:00.000Z")),
  pageSize = 100,
} = {}) {
  const dom = new JSDOM(templateHtml, { url: "http://localhost/" });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    FormData: globalThis.FormData,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.FormData = dom.window.FormData;

  const system = Object.assign(new dom.window.EventTarget(), { matches: false });
  dom.window.matchMedia = () => system;
  dom.window.Element.prototype.scrollIntoView = function () {};
  dom.window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  dom.window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new dom.window.Event("close"));
  };

  const tabStorage = storage.makePeer(({ key, oldValue, newValue }) => {
    // Switch global realm to this tab's window/document while dispatching its storage event.
    const saved = {
      window: globalThis.window,
      document: globalThis.document,
      FormData: globalThis.FormData,
    };
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.FormData = dom.window.FormData;
    try {
      dom.window.dispatchEvent(
        new dom.window.StorageEvent("storage", {
          key,
          oldValue,
          newValue,
        }),
      );
      scheduler.emit("storage", { key, oldValue, newValue });
    } finally {
      Object.assign(globalThis, saved);
    }
  });

  const app = mountApp({
    storage: tabStorage,
    now,
    attachments,
    sync: {
      scheduler,
      locks,
      pageSize,
    },
  });

  return {
    dom,
    app,
    storage: tabStorage,
    $(sel) {
      return dom.window.document.querySelector(sel);
    },
    activate() {
      globalThis.window = dom.window;
      globalThis.document = dom.window.document;
      globalThis.FormData = dom.window.FormData;
    },
    destroy() {
      tabStorage.detach();
      app.destroy();
      dom.window.close();
      Object.assign(globalThis, prevGlobals);
    },
  };
}

// ============================================================================
// Codec, Timestamp, UTF-8, Hash, Production Entry Graph & Adapter Isolation
// ============================================================================

test("AC1 codec: microsecond UTC canonicalization, bytewise UTF-8 order, SHA-256 hash, and production graph exclusion", () => {
  // Microsecond precision & timezone offset canonicalization
  assert.equal(
    canonicalizeTimestamp("2026-11-26T18:00:00.5+08:00"),
    "2026-11-26T10:00:00.500000Z",
  );
  assert.equal(
    canonicalizeTimestamp("2026-11-26 10:00:00.000001+00"),
    "2026-11-26T10:00:00.000001Z",
  );
  assert.equal(
    addOneMicrosecond("2026-11-26T10:00:00.999999Z"),
    "2026-11-26T10:00:01.000000Z",
  );
  assert.equal(
    compareTimestamps("2026-11-26T10:00:00.000001Z", "2026-11-26T10:00:00.000002Z"),
    -1,
  );
  assert.equal(
    compareKey(
      { updated_at: "2026-11-26T10:00:00.000001Z", id: "a" },
      { updated_at: "2026-11-26T10:00:00.000001Z", id: "b" },
    ),
    -1,
  );

  // Bytewise UTF-8 comparison (supplementary plane U+1F600 vs BMP U+FF00)
  // In UTF-16: 0xD83D < 0xFF00; in UTF-8: 0xF0 > 0xEF, so U+FF00 < U+1F600!
  assert.equal(compareUtf8("\uFF00", "\u{1F600}"), -1);
  assert.equal(compareUtf8("a", "b"), -1);
  assert.equal(compareUtf8("", "a"), -1);

  // Known SHA-256 vector: sha256("abc")
  assert.equal(
    hashLedgerText("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );

  // Verify src/sync-remote-memory.js is NOT referenced anywhere in production src/ files
  for (const file of [
    "../src/index.js",
    "../src/app.js",
    "../src/sync.js",
    "../src/store.js",
    "../src/storage.js",
    "../src/attachments.js",
  ]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(src, /sync-remote-memory/);
  }
});

test("Scenario 26 (AC1): memory server enforces row, blob, and subscription isolation across accounts and immutable blobs", async () => {
  const server = createMemoryServer();
  const alice = server.connect("alice");
  const bob = server.connect("bob");

  // Wrong principal write fails with access_denied
  await assert.rejects(
    () =>
      alice.pushRows("projects", [
        { user_id: "bob", id: "p1", name: "Spoof", position: 0, deleted: false },
      ]),
    (err) => err.code === "access_denied",
  );

  let bobHints = 0;
  let aliceHints = 0;
  const unsubBob = bob.subscribe(() => {
    bobHints += 1;
  });
  const unsubAlice = alice.subscribe(() => {
    aliceHints += 1;
  });

  // Alice writes row & blob
  const committed = await alice.pushRows("projects", [
    { user_id: "alice", id: "shared-id", name: "Alice Project", position: 0, deleted: false },
  ]);
  assert.equal(committed.length, 1);
  assert.equal(committed[0].user_id, "alice");
  assert.equal(aliceHints, 1);
  assert.equal(bobHints, 0);

  const bytesA = new Uint8Array([1, 2, 3, 4]);
  await alice.uploadBlob("img-1", new Blob([bytesA], { type: "image/webp" }));
  assert.equal(await alice.hasBlob("img-1"), true);
  assert.equal(await bob.hasBlob("img-1"), false);
  assert.equal(await bob.downloadBlob("img-1"), null);

  // Immutable blob check: overwriting with different bytes rejects, same bytes succeeds
  await alice.uploadBlob("img-1", new Blob([bytesA], { type: "image/webp" }));
  await assert.rejects(
    () => alice.uploadBlob("img-1", new Blob([new Uint8Array([9, 9, 9, 9])], { type: "image/webp" })),
    (err) => err.code === "invalid_data",
  );

  // Bob sees zero rows from Alice and can safely reuse the same local ID
  assert.deepEqual((await bob.pullSince("projects", null, 10)).rows, []);
  await bob.pushRows("projects", [
    { user_id: "bob", id: "shared-id", name: "Bob Project", position: 0, deleted: false },
  ]);
  assert.equal(aliceHints, 1);
  assert.equal(bobHints, 1);
  assert.equal((await alice.pullSince("projects", null, 10)).rows[0].name, "Alice Project");
  assert.equal((await bob.pullSince("projects", null, 10)).rows[0].name, "Bob Project");

  // Same-row timestamp never moves backward even with a frozen clock
  server.clock.freeze(true);
  const u1 = await alice.pushRows("projects", [
    { user_id: "alice", id: "shared-id", name: "Alice 2", position: 0, deleted: false },
  ]);
  const u2 = await alice.pushRows("projects", [
    { user_id: "alice", id: "shared-id", name: "Alice 3", position: 0, deleted: false },
  ]);
  assert.equal(compareTimestamps(u2[0].updated_at, u1[0].updated_at), 1);

  unsubBob();
  unsubAlice();
});

// ============================================================================
// Scenarios 1–10: Core Two-Device Sync, Conflicts, Undo, Moves, Final Project
// ============================================================================

test("Scenario 1 & 2: PC captures, phone completes (keeps ID & created_at); independent offline edits converge in either order", async () => {
  const server = createMemoryServer();
  const pc = createDevice({
    server,
    initialProjects: [{ id: "p1", name: "Stream", todos: [] }],
  });
  await pc.start();

  // Phone starts untouched and adopts PC's project
  const phone = createDevice({ server });
  await phone.start();
  assert.equal(phone.store.projects.length, 1);
  assert.equal(phone.store.projects[0].id, "p1");

  // Scenario 1: PC captures task, phone pulls and completes it
  const todo = createTodo({ title: "Check mic", dueDate: "2026-11-26" });
  const originalCreatedAt = todo.createdAt;
  pc.store.mutate("Task added", (projects) => addTodoToProject(projects[0], todo));
  await pc.flushDebounce();
  await phone.syncNow();
  assert.equal(phone.store.projects[0].todos.length, 1);
  assert.equal(phone.store.projects[0].todos[0].id, todo.id);

  phone.store.mutate("Task completed", (projects) => toggleComplete(projects[0].todos[0]));
  await phone.flushDebounce();
  await pc.syncNow();

  assert.equal(pc.store.projects[0].todos.length, 1);
  assert.equal(pc.store.projects[0].todos[0].id, todo.id);
  assert.equal(pc.store.projects[0].todos[0].completed, true);
  assert.equal(pc.store.projects[0].todos[0].createdAt, originalCreatedAt);

  // Scenario 2: Independent offline edits survive regardless of reconnect order
  // Order 1: Reconnect phone first, then PC
  pc.scheduler.setOnline(false);
  pc.remote.disconnect();
  phone.scheduler.setOnline(false);
  phone.remote.disconnect();

  const pcTask = createTodo({ title: "PC offline task" });
  const phoneTask = createTodo({ title: "Phone offline task" });
  pc.store.mutate("Task added", (p) => addTodoToProject(p[0], pcTask));
  phone.store.mutate("Task added", (p) => addTodoToProject(p[0], phoneTask));
  assert.equal(pc.engine.getStatus().phase, "offline");
  assert.equal(pc.engine.getStatus().waiting, 1);
  assert.equal(phone.engine.getStatus().phase, "offline");
  assert.equal(phone.engine.getStatus().waiting, 1);

  phone.remote.reconnect();
  phone.scheduler.setOnline(true);
  await flushMicrotasks();
  await phone.engine.whenIdle();
  pc.remote.reconnect();
  pc.scheduler.setOnline(true);
  await flushMicrotasks();
  await pc.engine.whenIdle();
  await phone.syncNow();

  const pcIds = pc.store.projects[0].todos.map((t) => t.id).sort();
  const phoneIds = phone.store.projects[0].todos.map((t) => t.id).sort();
  assert.deepEqual(pcIds, [todo.id, pcTask.id, phoneTask.id].sort());
  assert.deepEqual(phoneIds, pcIds);

  // Order 2: Reconnect PC first, then phone
  pc.scheduler.setOnline(false);
  pc.remote.disconnect();
  phone.scheduler.setOnline(false);
  phone.remote.disconnect();

  const pcTask2 = createTodo({ title: "PC offline task 2" });
  const phoneTask2 = createTodo({ title: "Phone offline task 2" });
  pc.store.mutate("Task added", (p) => addTodoToProject(p[0], pcTask2));
  phone.store.mutate("Task added", (p) => addTodoToProject(p[0], phoneTask2));
  assert.equal(pc.engine.getStatus().phase, "offline");
  assert.equal(pc.engine.getStatus().waiting, 1);
  assert.equal(phone.engine.getStatus().phase, "offline");
  assert.equal(phone.engine.getStatus().waiting, 1);

  pc.remote.reconnect();
  pc.scheduler.setOnline(true);
  await flushMicrotasks();
  await pc.engine.whenIdle();
  phone.remote.reconnect();
  phone.scheduler.setOnline(true);
  await flushMicrotasks();
  await phone.engine.whenIdle();
  await pc.syncNow();

  const pcIds2 = pc.store.projects[0].todos.map((t) => t.id).sort();
  const phoneIds2 = phone.store.projects[0].todos.map((t) => t.id).sort();
  assert.deepEqual(
    pcIds2,
    [todo.id, pcTask.id, phoneTask.id, pcTask2.id, phoneTask2.id].sort(),
  );
  assert.deepEqual(phoneIds2, pcIds2);

  pc.destroy();
  phone.destroy();
});

test("Scenario 3: same row with skewed client clocks resolves by last accepted server write", async () => {
  const server = createMemoryServer();
  // PC clock is 10 years behind; phone clock is 10 years ahead
  const pcSched = createFakeScheduler(Date.parse("2016-01-01T00:00:00.000Z"));
  const phoneSched = createFakeScheduler(Date.parse("2036-01-01T00:00:00.000Z"));

  const pc = createDevice({
    server,
    scheduler: pcSched,
    initialProjects: [
      {
        id: "p1",
        name: "Work",
        todos: [
          {
            id: "t1",
            title: "Initial",
            description: "",
            dueDate: "",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [],
          },
        ],
      },
    ],
  });
  await pc.start();
  const phone = createDevice({ server, scheduler: phoneSched });
  await phone.start();

  // Phone (year 2036 clock) writes FIRST -> server stamps earlier
  phone.store.mutate("Edit", (p) => updateTodo(p[0].todos[0], { title: "Phone first" }));
  await phone.flushDebounce();

  // PC (year 2016 clock) edits offline and pushes SECOND -> server stamps LATER -> PC wins!
  pc.store.mutate("Edit", (p) => updateTodo(p[0].todos[0], { title: "PC later" }));
  await pc.flushDebounce();
  await phone.syncNow();

  assert.equal(pc.store.projects[0].todos[0].title, "PC later");
  assert.equal(phone.store.projects[0].todos[0].title, "PC later");

  pc.destroy();
  phone.destroy();
});

test("Scenario 4: phone deletes while PC edits offline — both push orders follow server order", async () => {
  // Order A: Phone deletes first, PC edits push second -> resurrection!
  {
    const server = createMemoryServer();
    const pc = createDevice({
      server,
      initialProjects: [
        {
          id: "p1",
          name: "Work",
          todos: [
            {
              id: "t1",
              title: "Draft",
              description: "",
              dueDate: "",
              priority: "medium",
              completed: false,
              createdAt: "2026-11-26T10:00:00.000Z",
              attachments: [],
            },
          ],
        },
      ],
    });
    await pc.start();
    const phone = createDevice({ server });
    await phone.start();

    pc.scheduler.setOnline(false);
    pc.remote.disconnect();
    pc.store.mutate("Edit", (p) => updateTodo(p[0].todos[0], { title: "Resurrected" }));

    phone.store.mutate("Delete", (p) => removeTodoFromProject(p[0], "t1"));
    await phone.flushDebounce();
    assert.equal(server.inspect("user-a").tasks[0].deleted, true);

    pc.remote.reconnect();
    pc.scheduler.setOnline(true);
    await flushMicrotasks();
    await phone.syncNow();

    assert.equal(pc.store.projects[0].todos.length, 1);
    assert.equal(pc.store.projects[0].todos[0].title, "Resurrected");
    assert.equal(phone.store.projects[0].todos.length, 1);
    assert.equal(phone.store.projects[0].todos[0].title, "Resurrected");
    pc.destroy();
    phone.destroy();
  }

  // Order B: PC edits push first, phone delete pushes second -> removal!
  {
    const server = createMemoryServer();
    const pc = createDevice({
      server,
      initialProjects: [
        {
          id: "p1",
          name: "Work",
          todos: [
            {
              id: "t1",
              title: "Draft",
              description: "",
              dueDate: "",
              priority: "medium",
              completed: false,
              createdAt: "2026-11-26T10:00:00.000Z",
              attachments: [],
            },
          ],
        },
      ],
    });
    await pc.start();
    const phone = createDevice({ server });
    await phone.start();

    phone.scheduler.setOnline(false);
    phone.remote.disconnect();
    phone.store.mutate("Delete", (p) => removeTodoFromProject(p[0], "t1"));

    pc.store.mutate("Edit", (p) => updateTodo(p[0].todos[0], { title: "Edited before delete" }));
    await pc.flushDebounce();

    phone.remote.reconnect();
    phone.scheduler.setOnline(true);
    await flushMicrotasks();
    await pc.syncNow();

    assert.equal(pc.store.projects[0].todos.length, 0);
    assert.equal(phone.store.projects[0].todos.length, 0);
    pc.destroy();
    phone.destroy();
  }
});

test("Scenario 5 & 6: pending edit masks pull during paused push; edit during ack cannot clear new revision", async () => {
  const server = createMemoryServer();
  const pc = createDevice({
    server,
    initialProjects: [
      {
        id: "p1",
        name: "Work",
        todos: [
          {
            id: "t1",
            title: "Original",
            description: "",
            dueDate: "",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [],
          },
        ],
      },
    ],
  });
  await pc.start();
  const phone = createDevice({ server });
  await phone.start();

  // Scenario 5: PC edits t1 while push fails transiently; Phone updates t1; PC pulls
  pc.remote.failNext("pushRows", new SyncError("transient", "Temp error"));
  pc.store.mutate("PC Edit", (p) => updateTodo(p[0].todos[0], { title: "PC pending" }));
  await pc.flushDebounce();
  assert.equal(readOutbox(pc.storage).outbox.entries.length, 1);

  phone.store.mutate("Phone Edit", (p) => updateTodo(p[0].todos[0], { title: "Phone synced" }));
  await phone.flushDebounce();

  // Even when PC pulls Phone's newer server row, PC's pending local intent masks it!
  pc.remote.failNext("pushRows", new SyncError("transient", "Still failing"));
  await pc.syncNow();
  assert.equal(pc.store.projects[0].todos[0].title, "PC pending");
  assert.equal(readOutbox(pc.storage).outbox.entries.length, 1);

  // Scenario 6: Pause PC's pushRows; while in flight, edit t1 again -> old ack cannot clear new rev!
  const gate = pc.remote.pauseNext("pushRows");
  const passP = pc.syncNow();
  await gate.started;

  // User edits t1 again while push for "PC pending" is in flight
  pc.store.mutate("PC Edit 2", (p) => updateTodo(p[0].todos[0], { title: "PC final" }));
  const newRev = readOutbox(pc.storage).outbox.entries.find((e) => e.id === "t1").rev;

  gate.release();
  await passP;
  await pc.flushDebounce();
  await phone.syncNow();

  assert.equal(readOutbox(pc.storage).outbox.entries.length, 0);
  assert.equal(pc.store.projects[0].todos[0].title, "PC final");
  assert.equal(phone.store.projects[0].todos[0].title, "PC final");
  assert.ok(newRev);

  pc.destroy();
  phone.destroy();
});

test("Scenario 7 & 8 (AC5): pure ack preserves Undo and delete->Undo resurrects ID+image; remote edit dismisses stale Undo with no echo", async () => {
  const server = createMemoryServer();
  const imgBytes = new Uint8Array([10, 20, 30, 40]);
  const pcAtt = createAttachmentStore({
    backend: createMemoryBackend({
      initial: [["img-undo", new Blob([imgBytes], { type: "image/webp" })]],
    }),
  });
  const pc = createDevice({
    server,
    attachments: pcAtt,
    initialProjects: [
      {
        id: "p1",
        name: "Stream",
        todos: [
          {
            id: "t1",
            title: "With image",
            description: "",
            dueDate: "",
            priority: "high",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [makeAttachmentMeta("img-undo", imgBytes)],
          },
        ],
      },
    ],
  });
  await pc.start();
  const phone = createDevice({ server });
  await phone.start();

  // Scenario 7: Delete task on PC, push tombstone (pure ack) -> Undo MUST remain available!
  pc.store.mutate("Task deleted", (p) => removeTodoFromProject(p[0], "t1"));
  await pc.flushDebounce();
  assert.equal(pc.store.undoAvailable, true);
  assert.equal(server.inspect("user-a").tasks[0].deleted, true);

  // Undo restores same ID + image reference and syncs live to phone!
  assert.equal(pc.store.undo(), "Task deleted");
  await pc.flushDebounce();
  await phone.syncNow();

  assert.equal(phone.store.projects[0].todos.length, 1);
  assert.equal(phone.store.projects[0].todos[0].id, "t1");
  assert.equal(phone.store.projects[0].todos[0].attachments[0].id, "img-undo");

  // Scenario 8: Remote edit dismisses stale Undo without creating echo or new Undo; duplicate pull is inert
  pc.store.mutate("PC title", (p) => updateTodo(p[0].todos[0], { title: "Local edit" }));
  await pc.flushDebounce();
  assert.equal(pc.store.undoAvailable, true);

  phone.store.mutate("Phone title", (p) => updateTodo(p[0].todos[0], { title: "Remote wins" }));
  await phone.flushDebounce();

  pc.remote.clearTrace();
  await pc.syncNow();
  assert.equal(pc.store.projects[0].todos[0].title, "Remote wins");
  assert.equal(pc.store.undoAvailable, false);
  assert.equal(readOutbox(pc.storage).outbox.entries.length, 0);
  // Zero outgoing pushRows echo
  assert.equal(pc.remote.getTrace().filter((e) => e.method === "pushRows").length, 0);

  // Duplicate pull has zero effect
  const appliedBefore = pc.appliedCount;
  await pc.syncNow();
  assert.equal(pc.appliedCount, appliedBefore);

  pc.destroy();
  phone.destroy();
});

test("Scenario 9 & 10: project deletion tombstones children, moves & sibling positions converge; final-project delete and empty remote projection avoid Default loops", async () => {
  const server = createMemoryServer();
  const pc = createDevice({
    server,
    initialProjects: [
      {
        id: "p1",
        name: "Alpha",
        todos: [
          {
            id: "t1",
            title: "One",
            description: "",
            dueDate: "",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [],
          },
          {
            id: "t2",
            title: "Two",
            description: "",
            dueDate: "",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:01:00.000Z",
            attachments: [],
          },
        ],
      },
      {
        id: "p2",
        name: "Beta",
        todos: [
          {
            id: "t3",
            title: "Three",
            description: "",
            dueDate: "",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:02:00.000Z",
            attachments: [],
          },
        ],
      },
    ],
  });
  await pc.start();
  const phone = createDevice({ server });
  await phone.start();

  // Move t1 from Alpha to Beta, then delete Alpha (tombstones Alpha and remaining child t2)
  pc.store.mutate("Move task", (p) => moveTodo(p, "t1", "p2"));
  pc.store.mutate("Delete project", (p) => removeProject(p, "p1"));
  await pc.flushDebounce();
  await phone.syncNow();

  assert.equal(phone.store.projects.length, 1);
  assert.equal(phone.store.projects[0].id, "p2");
  assert.deepEqual(
    phone.store.projects[0].todos.map((t) => t.id),
    ["t3", "t1"],
  );
  assert.equal(server.inspect("user-a").projects.find((p) => p.id === "p1").deleted, true);
  assert.equal(server.inspect("user-a").tasks.find((t) => t.id === "t2").deleted, true);

  // Scenario 10a: Delete final project locally -> local fallback added once and synced
  pc.store.mutate("Delete final", (p) => removeProject(p, "p2"));
  await pc.flushDebounce();
  await phone.syncNow();
  assert.equal(pc.store.projects.length, 1);
  assert.equal(pc.store.projects[0].name, "Default");
  assert.equal(phone.store.projects.length, 1);
  assert.equal(phone.store.projects[0].id, pc.store.projects[0].id);

  // Scenario 10b: Remote empty projection (all server projects tombstoned) creates a local
  // placeholder Default excluded from outgoing rows (NO Default creation loop!)
  const fallbackId = pc.store.projects[0].id;
  server.injectRow(
    "user-a",
    "projects",
    { id: fallbackId, name: "Default", position: 0, deleted: true },
    { notify: true },
  );
  pc.remote.clearTrace();
  phone.remote.clearTrace();
  await pc.syncNow();
  await phone.syncNow();

  assert.equal(pc.store.projects.length, 1);
  assert.equal(pc.store.projects[0].name, "Default");
  assert.equal(phone.store.projects.length, 1);
  assert.equal(phone.store.projects[0].name, "Default");
  assert.equal(readOutbox(pc.storage).outbox.entries.length, 0);
  assert.equal(readOutbox(phone.storage).outbox.entries.length, 0);
  assert.equal(pc.remote.getTrace().filter((e) => e.method === "pushRows").length, 0);
  assert.equal(phone.remote.getTrace().filter((e) => e.method === "pushRows").length, 0);

  // First real edit on placeholder Default enqueues BOTH the placeholder parent and new task!
  const firstTask = createTodo({ title: "Revive ledger" });
  pc.store.mutate("Task added", (p) => addTodoToProject(p[0], firstTask));
  await pc.flushDebounce();
  await phone.syncNow();
  assert.equal(phone.store.projects[0].id, pc.store.projects[0].id);
  assert.equal(phone.store.projects[0].todos[0].id, firstTask.id);

  pc.destroy();
  phone.destroy();
});

// ============================================================================
// Scenarios 11–19: Import, Ties, Boundary, Delayed Tx, Partial Push, Blobs, Quota
// ============================================================================

test("Scenario 11: confirmed v2 import diffs add/change/delete and Undo syncs; cancel, invalid file, and failed blob/save leave queue unchanged", async () => {
  const server = createMemoryServer();
  const sched = createFakeScheduler();
  const locks = createFakeLocks();
  const storage = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([
      {
        id: "p1",
        name: "Original",
        todos: [
          {
            id: "t-old",
            title: "Old task",
            description: "",
            dueDate: "",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [],
          },
        ],
      },
    ]),
  });
  const backend = createMemoryBackend({ now: () => new Date(sched.now()) });
  const attStore = createAttachmentStore({ backend });
  const tab = mountJsdomTab({ storage, attachments: attStore, scheduler: sched, locks });
  const remote = server.connect("user-a");

  try {
    await tab.app.sync.start({ userId: "user-a", remote });
    await flushMicrotasks();
    assert.equal(readOutbox(tab.storage).outbox.entries.length, 0);

    const imgBytes = new Uint8Array([1, 3, 5, 7, 9]);
    const backup = exportBackup(
      [
        {
          id: "p-imp",
          name: "Imported",
          todos: [
            {
              id: "t-imp",
              title: "Imported task",
              description: "",
              dueDate: "2026-11-26",
              priority: "high",
              completed: false,
              createdAt: "2026-11-26T10:00:00.000Z",
              attachments: [makeAttachmentMeta("imp-img", imgBytes)],
            },
          ],
        },
      ],
      { "imp-img": { type: "image/webp", data: encodeBase64(imgBytes) } },
    );

    const chooseFile = async (text) => {
      tab.activate();
      tab.$('#desktop-sidebar [data-action="settings"]').click();
      Object.defineProperty(tab.$("#import-file"), "files", {
        configurable: true,
        value: [{ size: text.length, text: async () => text }],
      });
      tab.$("#import-file").dispatchEvent(new tab.dom.window.Event("change", { bubbles: true }));
      await flushMicrotasks();
    };

    // 1. Invalid file leaves queue unchanged
    await chooseFile("{bad json");
    assert.equal(readOutbox(tab.storage).outbox.entries.length, 0);

    // 2. Cancelled confirmation leaves queue unchanged
    await chooseFile(backup);
    assert.equal(tab.$("#confirm-dialog").open, true);
    tab.$("#confirm-dialog [data-close]").click();
    assert.equal(readOutbox(tab.storage).outbox.entries.length, 0);

    // 3. Failed blob write leaves queue unchanged
    backend.quotaExceeded = true;
    await chooseFile(backup);
    tab.$("#confirm-action").click();
    await flushMicrotasks();
    assert.equal(readOutbox(tab.storage).outbox.entries.length, 0);
    tab.$("#confirm-dialog [data-close]").click();
    backend.quotaExceeded = false;

    // 4. Failed localStorage save during replace leaves queue unchanged
    await chooseFile(backup);
    storage.failNextSet(STORAGE_KEY, new Error("QuotaExceededError"));
    tab.$("#confirm-action").click();
    await flushMicrotasks();
    assert.equal(readOutbox(tab.storage).outbox.entries.length, 0);
    tab.$("#confirm-dialog [data-close]").click();

    // 5. Confirmed import diffs old deletes + new adds and uploads blob before task
    await chooseFile(backup);
    tab.$("#confirm-action").click();
    await flushMicrotasks();
    assert.equal(tab.app.store.projects[0].id, "p-imp");
    assert.ok(readOutbox(tab.storage).outbox.entries.length >= 4);

    await sched.advanceBy(1000);
    await tab.app.sync.whenIdle();
    assert.equal(readOutbox(tab.storage).outbox.entries.length, 0);
    assert.equal(server.inspect("user-a").projects.find((p) => p.id === "p1").deleted, true);
    assert.equal(server.inspect("user-a").tasks.find((t) => t.id === "t-old").deleted, true);
    assert.equal(server.inspect("user-a").projects.find((p) => p.id === "p-imp").deleted, false);
    assert.deepEqual(server.inspect("user-a").blobIds, ["imp-img"]);

    // 6. Undo after synced import restores Original and syncs back
    tab.$("#undo").click();
    await sched.advanceBy(1000);
    await tab.app.sync.whenIdle();
    assert.equal(server.inspect("user-a").projects.find((p) => p.id === "p1").deleted, false);
    assert.equal(server.inspect("user-a").projects.find((p) => p.id === "p-imp").deleted, true);
  } finally {
    tab.destroy();
  }
});

test("Scenario 12, 13 & 14: timestamp ties across limit-1 pages, equal-stamp boundary updates, and delayed transactions recovered by full reconciliation", async () => {
  const server = createMemoryServer();
  const baseTime = "2026-11-26T10:00:00.000000Z";
  server.clock.set(baseTime);
  server.clock.freeze(true);

  // Inject multiple projects and tasks sharing exact same timestamp + 1 us differences
  server.injectRow("user-a", "projects", { id: "p-b", name: "Beta", position: 0, deleted: false }, { updated_at: baseTime });
  server.injectRow("user-a", "projects", { id: "p-c", name: "Gamma", position: 1, deleted: false }, { updated_at: baseTime });
  server.injectRow("user-a", "tasks", { id: "t-b", project_id: "p-b", title: "TB", description: "", due_date: "", priority: "medium", completed: false, created_at: "", attachments: [], position: 0, deleted: false }, { updated_at: baseTime });
  server.injectRow("user-a", "tasks", { id: "t-c", project_id: "p-b", title: "TC", description: "", due_date: "", priority: "medium", completed: false, created_at: "", attachments: [], position: 1, deleted: false }, { updated_at: addOneMicrosecond(baseTime) });

  // Pull with pageSize: 1!
  const dev = createDevice({ server, pageSize: 1 });
  await dev.start();
  assert.deepEqual(
    dev.store.projects.map((p) => p.id),
    ["p-b", "p-c"],
  );
  assert.deepEqual(
    dev.store.projects[0].todos.map((t) => t.id),
    ["t-b", "t-c"],
  );

  // Scenario 12: Inject a SMALLER ID ("p-a") at the EXACT boundary timestamp baseTime!
  // Incremental replay starts at { updated_at: last.updated_at, id: "" } and fetches "p-a"!
  server.injectRow(
    "user-a",
    "projects",
    { id: "p-a", name: "Alpha", position: 2, deleted: false },
    { updated_at: baseTime },
  );
  await dev.syncNow();
  assert.deepEqual(
    dev.store.projects.map((p) => p.id),
    ["p-b", "p-c", "p-a"],
  );

  // Scenario 13: Same ID changes at exact same boundary timestamp -> current server read wins; repeated read is inert
  server.injectRow(
    "user-a",
    "tasks",
    {
      id: "t-c",
      project_id: "p-b",
      title: "TC updated same stamp",
      description: "",
      due_date: "",
      priority: "high",
      completed: true,
      created_at: "",
      attachments: [],
      position: 1,
      deleted: false,
    },
    { updated_at: addOneMicrosecond(baseTime) },
  );
  await dev.syncNow();
  assert.equal(dev.store.projects[0].todos[1].title, "TC updated same stamp");
  const appliedBefore = dev.appliedCount;
  await dev.syncNow();
  assert.equal(dev.appliedCount, appliedBefore);

  // Scenario 14: Delayed transaction committed BEHIND the cursor beyond the 5 s incremental overlap, notifications suppressed!
  dev.remote.setSuppressHints(true);
  server.injectRow(
    "user-a",
    "tasks",
    {
      id: "t-late",
      project_id: "p-c",
      title: "Late visible tx",
      description: "",
      due_date: "",
      priority: "low",
      completed: false,
      created_at: "",
      attachments: [],
      position: 0,
      deleted: false,
    },
    { updated_at: "2026-11-26T09:59:50.000000Z", notify: false },
  );

  // Incremental poll does not see behind the 5 s overlap window yet
  await dev.syncNow();
  assert.equal(dev.store.projects[1].todos.length, 0);

  // Advance 15 minutes -> periodic full reconciliation recovers the missed ID!
  await dev.scheduler.advanceBy(15 * 60_000);
  await dev.engine.whenIdle();
  assert.equal(dev.store.projects[1].todos.length, 1);
  assert.equal(dev.store.projects[1].todos[0].id, "t-late");

  // Also verify reconnect triggers full reconciliation
  server.injectRow(
    "user-a",
    "tasks",
    {
      id: "t-late-reconnect",
      project_id: "p-c",
      title: "Late on reconnect",
      description: "",
      due_date: "",
      priority: "low",
      completed: false,
      created_at: "",
      attachments: [],
      position: 1,
      deleted: false,
    },
    { updated_at: "2026-11-26T09:59:49.000000Z", notify: false },
  );
  dev.scheduler.setOnline(false);
  dev.scheduler.setOnline(true);
  await flushMicrotasks();
  await dev.engine.whenIdle();
  assert.equal(dev.store.projects[1].todos.length, 2);

  dev.destroy();
});

test("Scenario 15: mid-batch prefix committed with lost reply reconciles exact matches and pushes only remainder", async () => {
  const server = createMemoryServer();
  const dev = createDevice({
    server,
    initialProjects: [{ id: "p1", name: "Work", todos: [] }],
  });
  await dev.start();

  // Add 3 tasks offline/before push
  dev.store.mutate("Add 3", (p) => {
    addTodoToProject(p[0], { ...createTodo({ title: "T1" }), id: "t1" });
    addTodoToProject(p[0], { ...createTodo({ title: "T2" }), id: "t2" });
    addTodoToProject(p[0], { ...createTodo({ title: "T3" }), id: "t3" });
  });

  // Server commits first 2 rows (t1, t2) then drops connection before replying!
  dev.remote.failNext("pushRows", {
    failAfterK: 2,
    error: new SyncError("transient", "Reply lost"),
  });

  await dev.flushDebounce();
  assert.equal(dev.engine.getStatus().phase, "error");
  assert.equal(readOutbox(dev.storage).outbox.entries.length, 3);
  assert.deepEqual(
    server.inspect("user-a").tasks.map((t) => t.id),
    ["t1", "t2"],
  );

  // Backoff retry after 1 s reconciles t1 & t2 from server and pushes ONLY t3!
  dev.remote.clearTrace();
  await dev.scheduler.advanceBy(1000);
  await dev.engine.whenIdle();

  assert.equal(dev.engine.getStatus().phase, "synced");
  assert.equal(readOutbox(dev.storage).outbox.entries.length, 0);
  assert.deepEqual(
    server.inspect("user-a").tasks.map((t) => t.id),
    ["t1", "t2", "t3"],
  );
  const pushCalls = dev.remote.getTrace().filter((e) => e.method === "pushRows");
  assert.equal(pushCalls.length, 1);
  assert.equal(pushCalls[0].count, 1); // Only t3 pushed!

  dev.destroy();
});

test("Scenario 16 & 17 (AC3): image uploads precede tasks, independent rows progress, confirmed bytes reuse hasBlob, and missing local image fails explicitly", async () => {
  const server = createMemoryServer();
  const bytes1 = new Uint8Array([1, 2, 3, 4]);
  const attStore = createAttachmentStore({
    backend: createMemoryBackend({
      initial: [["img-ok", new Blob([bytes1], { type: "image/webp" })]],
    }),
  });
  const dev = createDevice({
    server,
    attachments: attStore,
    initialProjects: [{ id: "p1", name: "Work", todos: [] }],
  });
  await dev.start();

  // Add one task WITH img-ok and one independent task WITHOUT images
  dev.store.mutate("Add both", (p) => {
    addTodoToProject(p[0], {
      ...createTodo({ title: "Needs image" }),
      id: "t-img",
      attachments: [makeAttachmentMeta("img-ok", bytes1)],
    });
    addTodoToProject(p[0], {
      ...createTodo({ title: "Plain task" }),
      id: "t-plain",
    });
  });

  // Fail uploadBlob once -> t-img MUST NOT be pushed, t-plain MUST progress!
  dev.remote.failNext("uploadBlob", new SyncError("transient", "Upload hiccup"));
  await dev.flushDebounce();

  assert.deepEqual(
    server.inspect("user-a").tasks.map((t) => t.id),
    ["t-plain"],
  );
  assert.equal(dev.engine.getStatus().phase, "error");
  assert.equal(dev.engine.getStatus().waiting, 1);

  // Retry succeeds -> uploadBlob precedes pushRows for t-img!
  dev.remote.clearTrace();
  await dev.scheduler.advanceBy(1000);
  await dev.engine.whenIdle();

  const trace = dev.remote.getTrace();
  const uploadIdx = trace.findIndex((e) => e.method === "uploadBlob" && e.id === "img-ok");
  const pushIdx = trace.findIndex((e) => e.method === "pushRows" && e.table === "tasks");
  assert.ok(uploadIdx !== -1 && pushIdx !== -1 && uploadIdx < pushIdx);
  assert.equal(dev.engine.getStatus().phase, "synced");

  // Scenario 17a: Remote-present / local-missing image pushes without downloading or re-uploading!
  await attStore.delete("img-ok");
  dev.remote.clearTrace();
  dev.store.mutate("Edit title only", (p) =>
    updateTodo(p[0].todos.find((t) => t.id === "t-img"), { title: "Edited without local blob" }),
  );
  await dev.flushDebounce();
  assert.equal(dev.engine.getStatus().phase, "synced");
  assert.equal(dev.remote.getTrace().filter((e) => e.method === "uploadBlob").length, 0);
  assert.equal(dev.remote.getTrace().filter((e) => e.method === "downloadBlob").length, 0);

  // Scenario 17b: Missing BOTH locally and remotely fails explicitly without stripping metadata!
  dev.store.mutate("Add broken placeholder", (p) => {
    addTodoToProject(p[0], {
      ...createTodo({ title: "Placeholder task" }),
      id: "t-missing",
      attachments: [makeAttachmentMeta("img-nowhere", new Uint8Array([9, 9]))],
    });
  });
  await dev.flushDebounce();
  assert.equal(dev.engine.getStatus().phase, "error");
  assert.match(dev.engine.getStatus().reason, /Image missing on this device/i);
  assert.equal(
    dev.store.projects[0].todos.find((t) => t.id === "t-missing").attachments[0].id,
    "img-nowhere",
  );
  assert.equal(server.inspect("user-a").tasks.some((t) => t.id === "t-missing"), false);

  dev.destroy();
});

test("Scenario 18 & 19: reload while offline persists queue/pins/cursor; quota failures & crash-between-outbox-and-ledger stay safe", async () => {
  const server = createMemoryServer();
  const sharedStorage = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([{ id: "p1", name: "Work", todos: [] }]),
  });
  const sharedAtt = createAttachmentStore({ backend: createMemoryBackend() });
  const imgBytes = new Uint8Array([4, 5, 6]);
  await sharedAtt.put("img-off", new Blob([imgBytes], { type: "image/webp" }));

  // Device links, goes offline, queues an edit with image, then RELOADS (destroy + remount)
  let dev = createDevice({ server, storage: sharedStorage, attachments: sharedAtt });
  await dev.start();
  dev.scheduler.setOnline(false);
  dev.remote.disconnect();

  dev.store.mutate("Offline add", (p) =>
    addTodoToProject(p[0], {
      ...createTodo({ title: "Survives reload" }),
      id: "t-off",
      attachments: [makeAttachmentMeta("img-off", imgBytes)],
    }),
  );
  assert.equal(readOutbox(sharedStorage).outbox.owner, "user-a");
  assert.ok(readOutbox(sharedStorage).outbox.pendingUploads.includes("img-off"));
  dev.destroy();

  // Remount from persisted storage while still offline, then reconnect -> converges!
  const sched2 = createFakeScheduler();
  sched2.setOnline(false, { emit: false });
  dev = createDevice({
    server,
    storage: sharedStorage,
    attachments: sharedAtt,
    scheduler: sched2,
  });
  await dev.start();
  assert.equal(dev.engine.getStatus().phase, "offline");
  assert.equal(dev.engine.getStatus().waiting, 1);

  sched2.setOnline(true);
  await flushMicrotasks();
  await dev.engine.whenIdle();
  assert.equal(dev.engine.getStatus().phase, "synced");
  assert.equal(server.inspect("user-a").tasks[0].id, "t-off");
  assert.deepEqual(server.inspect("user-a").blobIds, ["img-off"]);

  // Scenario 19a: Quota error on outbox write OR ledger write rolls back and preserves prior Undo!
  dev.store.mutate("Good edit", (p) => updateTodo(p[0].todos[0], { title: "Good" }));
  assert.equal(dev.store.undoAvailable, true);

  sharedStorage.failNextSet(OUTBOX_KEY, new Error("QuotaExceededError"));
  assert.throws(
    () => dev.store.mutate("Blocked outbox", (p) => updateTodo(p[0].todos[0], { title: "Lost 1" })),
    /save/i,
  );
  assert.equal(dev.store.projects[0].todos[0].title, "Good");
  assert.equal(dev.store.undoAvailable, true);

  sharedStorage.failNextSet(STORAGE_KEY, new Error("QuotaExceededError"));
  assert.throws(
    () => dev.store.mutate("Blocked ledger", (p) => updateTodo(p[0].todos[0], { title: "Lost 2" })),
    /save/i,
  );
  assert.equal(dev.store.projects[0].todos[0].title, "Good");
  assert.equal(dev.store.undoAvailable, true);

  // Scenario 19b (B-O-04): Simulated crash after outbox write before ledger write drops
  // leftover entries whose push-time materialized row equals the known server row (zero pushRows!),
  // so an intervening edit from another device is never clobbered.
  await dev.flushDebounce();

  // Another device edits t-off on the server while this device hasn't pulled yet:
  server.injectRow("user-a", "tasks", {
    id: "t-off",
    project_id: "p1",
    title: "Updated by other device",
    description: "",
    due_date: "",
    priority: "medium",
    completed: false,
    created_at: dev.store.projects[0].todos[0].createdAt,
    attachments: [makeAttachmentMeta("img-off", imgBytes)],
    position: 0,
    deleted: false,
  });

  // Leftover "changed" entry for p1 (unchanged locally vs known), leftover "delete" entry
  // for t-off (still live & unchanged locally vs known), and create entry for nonexistent t-ghost!
  const crashedOutbox = readOutbox(sharedStorage).outbox;
  crashedOutbox.entries.push(
    { table: "projects", id: "p1", rev: "crash-changed-proj-rev" },
    {
      table: "tasks",
      id: "t-off",
      rev: "crash-del-rev",
      tombstone: {
        id: "t-off",
        project_id: "p1",
        title: "Good",
        description: "",
        due_date: "",
        priority: "medium",
        completed: false,
        created_at: "",
        attachments: [],
        position: 0,
        deleted: true,
      },
    },
    { table: "tasks", id: "t-ghost", rev: "crash-add-rev" },
  );
  sharedStorage.setItem(OUTBOX_KEY, JSON.stringify(crashedOutbox));

  dev.remote.clearTrace();
  await dev.syncNow();
  assert.equal(dev.engine.getStatus().phase, "synced");
  assert.equal(readOutbox(sharedStorage).outbox.entries.length, 0);
  // Zero pushRows calls: leftover entries equal to known rows were dropped, not pushed!
  assert.equal(dev.remote.getTrace().filter((e) => e.method === "pushRows").length, 0);
  // t-off is still live AND other device's edit was pulled cleanly instead of being clobbered!
  assert.equal(server.inspect("user-a").tasks.length, 1);
  assert.equal(server.inspect("user-a").tasks[0].id, "t-off");
  assert.equal(server.inspect("user-a").tasks[0].deleted, false);
  assert.equal(server.inspect("user-a").tasks[0].title, "Updated by other device");
  assert.equal(dev.store.projects[0].todos[0].title, "Updated by other device");

  dev.destroy();
});

// ============================================================================
// Scenarios 20–25: First Sign-In, Default Lookalikes, Merge Collisions, Switch
// ============================================================================

test("Scenario 20, 21 & 22: empty account bootstraps; clean Default adopts; Default lookalikes request merge choice", async () => {
  // Scenario 20: Empty account uploads full ledger & images
  const server = createMemoryServer();
  const imgBytes = new Uint8Array([7, 8, 9]);
  const att = createAttachmentStore({
    backend: createMemoryBackend({
      initial: [["boot-img", new Blob([imgBytes], { type: "image/webp" })]],
    }),
  });
  const pc = createDevice({
    server,
    attachments: att,
    initialProjects: [
      {
        id: "p1",
        name: "Existing",
        todos: [
          {
            id: "t1",
            title: "Pre-sync task",
            description: "",
            dueDate: "",
            priority: "high",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [makeAttachmentMeta("boot-img", imgBytes)],
          },
        ],
      },
    ],
  });
  await pc.start();
  assert.equal(pc.engine.getPendingMerge(), null);
  assert.equal(server.inspect("user-a").projects.length, 1);
  assert.equal(server.inspect("user-a").tasks.length, 1);
  assert.deepEqual(server.inspect("user-a").blobIds, ["boot-img"]);

  // Scenario 21: Provably untouched fresh device adopts without uploading synthetic Default
  const cleanPhone = createDevice({ server });
  const syntheticDefaultId = cleanPhone.store.projects[0].id;
  await cleanPhone.start();
  assert.equal(cleanPhone.engine.getPendingMerge(), null);
  assert.equal(cleanPhone.store.projects.length, 1);
  assert.equal(cleanPhone.store.projects[0].id, "p1");
  assert.equal(
    server.inspect("user-a").projects.some((p) => p.id === syntheticDefaultId),
    false,
  );
  cleanPhone.destroy();

  // Scenario 22: All 4 Default lookalikes MUST request a merge choice!
  // 22a. Unmarked legacy Default stored in localStorage
  const legacyDev = createDevice({
    server,
    initialProjects: [{ id: "legacy-def", name: "Default", todos: [] }],
  });
  await legacyDev.start();
  assert.equal(legacyDev.engine.getPendingMerge()?.kind, "first-signin-merge");
  legacyDev.destroy();

  // 22b. Fresh Default edited then undone
  const editedUndone = createDevice({ server });
  editedUndone.store.mutate("Add", (p) => addTodoToProject(p[0], createTodo({ title: "Temp" })));
  editedUndone.store.undo();
  await editedUndone.start();
  assert.equal(editedUndone.engine.getPendingMerge()?.kind, "first-signin-merge");
  editedUndone.destroy();

  // 22c. Fresh Default renamed to Work then renamed back to Default
  const renamedBack = createDevice({ server });
  const defId = renamedBack.store.projects[0].id;
  renamedBack.store.mutate("Rename 1", (p) => renameProject(p, defId, "Work"));
  renamedBack.store.mutate("Rename 2", (p) => renameProject(p, defId, "Default"));
  await renamedBack.start();
  assert.equal(renamedBack.engine.getPendingMerge()?.kind, "first-signin-merge");
  renamedBack.destroy();

  // 22d. Imported identical Default
  const importedDef = createDevice({ server });
  importedDef.store.replace([{ id: "imp-def", name: "Default", todos: [] }]);
  await importedDef.start();
  assert.equal(importedDef.engine.getPendingMerge()?.kind, "first-signin-merge");
  importedDef.destroy();

  pc.destroy();
});

test("Scenario 23 & 24 (Chief decision #1): Combine keeps device copy with fresh ID & '(this device)', Use account offers backup and makes zero remote writes", async () => {
  const server = createMemoryServer();
  const imgA = new Uint8Array([1, 1, 1, 1]);
  const imgDev = new Uint8Array([2, 2, 2, 2]);

  // Seed account with p-shared ("Cloud Work"), p-deleted (tombstone), t-shared, t-same
  server.injectRow("user-a", "projects", { id: "p-shared", name: "Cloud Work", position: 0, deleted: false });
  server.injectRow("user-a", "projects", { id: "p-tomb", name: "Deleted Cloud", position: 1, deleted: true });
  server.injectRow("user-a", "tasks", {
    id: "t-shared",
    project_id: "p-shared",
    title: "Cloud title",
    description: "",
    due_date: "",
    priority: "high",
    completed: false,
    created_at: "2026-11-26T10:00:00.000Z",
    attachments: [makeAttachmentMeta("att-dup", imgA)],
    position: 0,
    deleted: false,
  });
  server.injectRow("user-a", "tasks", {
    id: "t-same",
    project_id: "p-shared",
    title: "Identical task",
    description: "",
    due_date: "",
    priority: "medium",
    completed: false,
    created_at: "2026-11-26T10:00:00.000Z",
    attachments: [],
    position: 1,
    deleted: false,
  });
  await server.injectBlob("user-a", "att-dup", new Blob([imgA], { type: "image/webp" }));

  // Device has colliding p-shared ("Device Work"), colliding p-tomb (live with task t-orphan-dev),
  // colliding t-shared (with colliding att-dup), identical t-same, and device-only task t-dev-only
  const deviceInitial = [
    {
      id: "p-shared",
      name: "Device Work",
      todos: [
        {
          id: "t-shared",
          title: "Device title",
          description: "",
          dueDate: "",
          priority: "low",
          completed: true,
          createdAt: "2026-11-26T09:00:00.000Z",
          attachments: [makeAttachmentMeta("att-dup", imgDev)],
        },
        {
          id: "t-same",
          title: "Identical task",
          description: "",
          dueDate: "",
          priority: "medium",
          completed: false,
          createdAt: "2026-11-26T10:00:00.000Z",
          attachments: [],
        },
        {
          id: "t-dev-only",
          title: "Only on device",
          description: "",
          dueDate: "",
          priority: "medium",
          completed: false,
          createdAt: "2026-11-26T10:00:00.000Z",
          attachments: [],
        },
      ],
    },
    {
      id: "p-tomb",
      name: "Still live locally",
      todos: [
        {
          id: "t-in-tomb",
          title: "Task in deleted cloud project",
          description: "",
          dueDate: "",
          priority: "medium",
          completed: false,
          createdAt: "2026-11-26T10:00:00.000Z",
          attachments: [],
        },
      ],
    },
  ];

  // Scenario 23: Combine both
  const devAtt = createAttachmentStore({
    backend: createMemoryBackend({
      initial: [["att-dup", new Blob([imgDev], { type: "image/webp" })]],
    }),
  });
  const dev1 = createDevice({ server, attachments: devAtt, initialProjects: deviceInitial });
  await dev1.start();

  const req = dev1.engine.getPendingMerge();
  assert.equal(req.kind, "first-signin-merge");
  assert.equal(dev1.engine.getStatus().phase, "idle"); // Never reports synced while merge pending!
  assert.ok(req.collisions.some((c) => c.kind === "project" && c.id === "p-shared"));
  assert.ok(req.collisions.some((c) => c.kind === "project" && c.id === "p-tomb"));
  assert.ok(req.collisions.some((c) => c.kind === "task" && c.id === "t-shared"));
  // Identical live task t-same collapses and is NOT listed as a collision
  assert.equal(req.collisions.some((c) => c.id === "t-same"), false);

  // Stale revision rejected without committing
  const staleRes = await dev1.engine.resolveMerge("combine", "wrong-revision");
  assert.equal(staleRes.applied, false);
  assert.equal(staleRes.stale, true);

  // Confirm combine with current revision
  const res = await dev1.engine.resolveMerge("combine", req.revision);
  assert.equal(res.applied, true);
  await dev1.engine.whenIdle();
  assert.equal(dev1.engine.getStatus().phase, "synced");

  // Account keeps IDs; device versions kept as copies with fresh IDs!
  const pShared = dev1.store.projects.find((p) => p.id === "p-shared");
  const pCopy = dev1.store.projects.find((p) => p.name === "Device Work (this device)");
  const pTombCopy = dev1.store.projects.find((p) => p.name === "Still live locally (this device)");
  assert.equal(pShared.name, "Cloud Work");
  assert.ok(pCopy && pCopy.id !== "p-shared");
  assert.ok(pTombCopy && pTombCopy.id !== "p-tomb");
  // Task in tombstoned project moved into the copied project so nothing is lost!
  assert.equal(pTombCopy.todos.length, 1);
  assert.equal(pTombCopy.todos[0].id, "t-in-tomb");
  // Account task keeps t-shared; device task copy stays in p-shared with fresh ID & fresh attachment ID
  const acctTask = pShared.todos.find((t) => t.id === "t-shared");
  const devTaskCopy = pShared.todos.find((t) => t.title === "Device title");
  assert.equal(acctTask.title, "Cloud title");
  assert.ok(devTaskCopy && devTaskCopy.id !== "t-shared");
  assert.notEqual(devTaskCopy.attachments[0].id, "att-dup");
  assert.ok(pShared.todos.some((t) => t.id === "t-dev-only"));
  // Identical task collapsed once (not duplicated!)
  assert.equal(pShared.todos.filter((t) => t.title === "Identical task").length, 1);
  // Original account tombstone stayed deleted on server
  assert.equal(server.inspect("user-a").projects.find((p) => p.id === "p-tomb").deleted, true);

  dev1.destroy();

  // Scenario 24: Use account's data -> backup export + cancel preserves both; confirm makes ZERO remote writes!
  const dev2Att = createAttachmentStore({
    backend: createMemoryBackend({
      initial: [["att-dup", new Blob([imgDev], { type: "image/webp" })]],
    }),
  });
  const dev2 = createDevice({
    server,
    attachments: dev2Att,
    initialProjects: [
      {
        id: "p-local-only",
        name: "Local Only",
        todos: [
          {
            id: "t-local-only",
            title: "Has 1 present and 1 missing image",
            description: "",
            dueDate: "",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [
              makeAttachmentMeta("att-dup", imgDev),
              makeAttachmentMeta("att-missing", new Uint8Array([3, 3])),
            ],
          },
        ],
      },
    ],
  });
  await dev2.start();
  const req2 = dev2.engine.getPendingMerge();
  assert.equal(req2.kind, "first-signin-merge");

  // Backup offer produces valid F004 v2 backup with accurate image + missing counts
  const backup = await req2.prepareBackup();
  assert.equal(backup.imageCount, 1);
  assert.equal(backup.missingImagesCount, 1);
  const parsedBackup = parseBackupBundle(backup.json);
  assert.equal(parsedBackup.version, 2);
  assert.equal(parsedBackup.projects[0].id, "p-local-only");

  // Cancel preserves device data untouched and makes zero remote writes
  dev2.remote.clearTrace();
  const cancelRes = await dev2.engine.resolveMerge("cancel", req2.revision);
  assert.equal(cancelRes.cancelled, true);
  assert.equal(dev2.store.projects[0].id, "p-local-only");
  assert.equal(dev2.remote.getTrace().filter((e) => e.method === "pushRows").length, 0);

  // Restart and confirm "use-account" -> adopts account with ZERO remote writes!
  await dev2.start();
  dev2.remote.clearTrace();
  const req3 = dev2.engine.getPendingMerge();
  const adoptRes = await dev2.engine.resolveMerge("use-account", req3.revision);
  assert.equal(adoptRes.applied, true);
  await dev2.engine.whenIdle();
  assert.equal(dev2.remote.getTrace().filter((e) => e.method === "pushRows").length, 0);
  assert.equal(dev2.remote.getTrace().filter((e) => e.method === "uploadBlob").length, 0);
  assert.equal(dev2.store.projects.some((p) => p.id === "p-shared"), true);
  assert.equal(dev2.store.projects.some((p) => p.id === "p-local-only"), false);

  dev2.destroy();
});

test("B-O-07: Combine attachment collisions fall back to remote.downloadBlob when local bytes missing, keep original ID on identical tombstoned/remote bytes, and reject missing-everywhere blobs", async () => {
  const server = createMemoryServer();
  const bytesLive = new Uint8Array([10, 20, 30, 40]);
  const bytesSame = new Uint8Array([50, 60, 70, 80]);
  const bytesDiff = new Uint8Array([99, 98, 97, 96]);

  server.injectRow("user-a", "projects", { id: "p1", name: "Cloud", position: 0, deleted: false });
  server.injectRow("user-a", "tasks", {
    id: "t-live",
    project_id: "p1",
    title: "Cloud live",
    description: "",
    due_date: "",
    priority: "medium",
    completed: false,
    created_at: "2026-11-26T10:00:00.000Z",
    attachments: [makeAttachmentMeta("att-live", bytesLive)],
    position: 0,
    deleted: false,
  });
  // Tombstoned remote tasks whose blobs still exist in remote storage
  server.injectRow("user-a", "tasks", {
    id: "t-old-same",
    project_id: "p1",
    title: "Old deleted same",
    description: "",
    due_date: "",
    priority: "medium",
    completed: false,
    created_at: "2026-11-26T09:00:00.000Z",
    attachments: [makeAttachmentMeta("att-same", bytesSame)],
    position: 1,
    deleted: true,
  });
  server.injectRow("user-a", "tasks", {
    id: "t-old-diff",
    project_id: "p1",
    title: "Old deleted diff",
    description: "",
    due_date: "",
    priority: "medium",
    completed: false,
    created_at: "2026-11-26T09:00:00.000Z",
    attachments: [makeAttachmentMeta("att-diff", bytesSame)],
    position: 2,
    deleted: true,
  });
  await server.injectBlob("user-a", "att-live", new Blob([bytesLive], { type: "image/webp" }));
  await server.injectBlob("user-a", "att-same", new Blob([bytesSame], { type: "image/webp" }));
  await server.injectBlob("user-a", "att-diff", new Blob([bytesSame], { type: "image/webp" }));

  // Device has:
  // 1. Colliding live task t-live with att-live whose local bytes are MISSING -> must fall back to remote.downloadBlob("att-live")!
  // 2. Device-only task t-keep-id referencing att-same with IDENTICAL bytes -> must KEEP original ID "att-same"!
  // 3. Device-only task t-remap-id referencing att-diff with DIFFERENT bytes -> must remap to fresh ID!
  const devAtt = createAttachmentStore({
    backend: createMemoryBackend({
      initial: [
        ["att-same", new Blob([bytesSame], { type: "image/webp" })],
        ["att-diff", new Blob([bytesDiff], { type: "image/webp" })],
      ],
    }),
  });
  const dev = createDevice({
    server,
    attachments: devAtt,
    initialProjects: [
      {
        id: "p1",
        name: "Cloud",
        todos: [
          {
            id: "t-live",
            title: "Device live copy",
            description: "",
            dueDate: "",
            priority: "high",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [makeAttachmentMeta("att-live", bytesLive)],
          },
          {
            id: "t-keep-id",
            title: "Same remote bytes",
            description: "",
            dueDate: "",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [makeAttachmentMeta("att-same", bytesSame)],
          },
          {
            id: "t-remap-id",
            title: "Different remote bytes",
            description: "",
            dueDate: "",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [makeAttachmentMeta("att-diff", bytesDiff)],
          },
        ],
      },
    ],
  });
  await dev.start();
  const req = dev.engine.getPendingMerge();
  assert.equal(req.kind, "first-signin-merge");
  const res = await dev.engine.resolveMerge("combine", req.revision);
  assert.equal(res.applied, true);
  await dev.engine.whenIdle();
  assert.equal(dev.engine.getStatus().phase, "synced");

  const todos = dev.store.projects[0].todos;
  // 1. Live collision with missing local bytes fell back to remote.downloadBlob("att-live") and uploaded fresh copy!
  const liveCopy = todos.find((t) => t.title === "Device live copy");
  assert.ok(liveCopy);
  const copiedAttId = liveCopy.attachments[0].id;
  assert.notEqual(copiedAttId, "att-live");
  const copiedBlob = await devAtt.get(copiedAttId);
  assert.ok(copiedBlob);
  assert.deepEqual([...new Uint8Array(await copiedBlob.arrayBuffer())], [...bytesLive]);
  assert.ok(server.inspect("user-a").blobIds.includes(copiedAttId));

  // 2. Identical bytes kept original ID "att-same"!
  const keptTask = todos.find((t) => t.id === "t-keep-id");
  assert.equal(keptTask.attachments[0].id, "att-same");

  // 3. Different bytes against remote blob remapped to fresh ID with device's bytes!
  const remappedTask = todos.find((t) => t.id === "t-remap-id");
  const remappedId = remappedTask.attachments[0].id;
  assert.notEqual(remappedId, "att-diff");
  const remappedBlob = await devAtt.get(remappedId);
  assert.deepEqual([...new Uint8Array(await remappedBlob.arrayBuffer())], [...bytesDiff]);
  dev.destroy();

  // 4. Missing BOTH locally AND remotely on live collision rejects instead of silently skipping!
  const server2 = createMemoryServer();
  server2.injectRow("user-a", "projects", { id: "p1", name: "Cloud", position: 0, deleted: false });
  server2.injectRow("user-a", "tasks", {
    id: "t-live",
    project_id: "p1",
    title: "Cloud live",
    description: "",
    due_date: "",
    priority: "medium",
    completed: false,
    created_at: "2026-11-26T10:00:00.000Z",
    attachments: [makeAttachmentMeta("att-nowhere", bytesLive)],
    position: 0,
    deleted: false,
  });
  const devMissing = createDevice({
    server: server2,
    initialProjects: [
      {
        id: "p1",
        name: "Cloud",
        todos: [
          {
            id: "t-live",
            title: "Device copy missing blob",
            description: "",
            dueDate: "",
            priority: "high",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [makeAttachmentMeta("att-nowhere", bytesLive)],
          },
        ],
      },
    ],
  });
  await devMissing.start();
  const reqMiss = devMissing.engine.getPendingMerge();
  await assert.rejects(
    () => devMissing.engine.resolveMerge("combine", reqMiss.revision),
    (err) => err.code === "missing_blob",
  );
  // Pending merge and device ledger stay intact on error
  assert.equal(devMissing.engine.getPendingMerge()?.kind, "first-signin-merge");
  assert.equal(devMissing.store.projects[0].todos[0].title, "Device copy missing blob");
  devMissing.destroy();
});

test("Scenario 25 (B-O-03): account switch always prompts with backup & explicit confirm, defers while dirty, isolates identical IDs & empty account, and fences delayed ack/download after switch", async () => {
  const server = createMemoryServer();
  const bytesA = new Uint8Array([1, 2, 3, 4]);
  const bytesB = new Uint8Array([9, 8, 7, 6]);

  // Seed Bob's account with IDENTICAL project/task/attachment IDs to Alice!
  server.injectRow("bob", "projects", { id: "same-p", name: "Bob Project", position: 0, deleted: false });
  server.injectRow("bob", "tasks", {
    id: "same-t",
    project_id: "same-p",
    title: "Bob Secret",
    description: "",
    due_date: "",
    priority: "high",
    completed: false,
    created_at: "2026-11-26T10:00:00.000Z",
    attachments: [makeAttachmentMeta("same-att", bytesB)],
    position: 0,
    deleted: false,
  });
  await server.injectBlob("bob", "same-att", new Blob([bytesB], { type: "image/webp" }));

  const sharedStorage = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([
      {
        id: "same-p",
        name: "Alice Project",
        todos: [
          {
            id: "same-t",
            title: "Alice Private",
            description: "",
            dueDate: "",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [makeAttachmentMeta("same-att", bytesA)],
          },
        ],
      },
    ]),
  });
  const sharedAtt = createAttachmentStore({
    backend: createMemoryBackend({
      initial: [["same-att", new Blob([bytesA], { type: "image/webp" })]],
    }),
  });

  let dirty = false;
  const dev = createDevice({
    server,
    userId: "alice",
    storage: sharedStorage,
    attachments: sharedAtt,
    isDirty: () => dirty,
  });
  await dev.start();
  assert.equal(server.inspect("alice").tasks[0].title, "Alice Private");

  // Alice goes offline, makes an unsynced edit, then signs out!
  dev.scheduler.setOnline(false);
  dev.remote.disconnect();
  dev.store.mutate("Alice offline", (p) =>
    updateTodo(p[0].todos[0], { title: "Alice Unsynced" }),
  );
  assert.equal(readOutbox(sharedStorage).outbox.entries.length, 1);
  dev.engine.stop();

  // Back online: Carol (EMPTY account) tries to sign in -> MUST route through switch decision!
  dev.scheduler.setOnline(true);
  const carolRemote = server.connect("carol");
  await dev.engine.start({ userId: "carol", remote: carolRemote });
  const switchReq = dev.engine.getPendingMerge();
  assert.equal(switchReq.kind, "account-switch");
  assert.match(switchReq.message, /This device has data from another account/);
  assert.match(switchReq.message, /1 change from the other account hasn't synced/);
  assert.equal(switchReq.confirmLabel, "Use the new account");
  assert.deepEqual(switchReq.choices, ["use-new-account", "cancel"]);
  assert.equal(server.inspect("carol").projects.length, 0);

  // Backup exports Alice's unsynced ledger + image; cancel preserves Alice's data & outbox!
  const aliceBackup = await switchReq.prepareBackup();
  assert.equal(parseBackupBundle(aliceBackup.json).projects[0].todos[0].title, "Alice Unsynced");
  await dev.engine.resolveMerge("cancel", switchReq.revision);
  assert.equal(dev.store.projects[0].todos[0].title, "Alice Unsynced");
  assert.equal(readOutbox(sharedStorage).outbox.owner, "alice");
  assert.equal(readOutbox(sharedStorage).outbox.entries.length, 1);

  // Now Bob tries to sign in and confirms "use-new-account"!
  const bobRemote = server.connect("bob");
  await dev.engine.start({ userId: "bob", remote: bobRemote });
  const switchBob = dev.engine.getPendingMerge();
  assert.equal(switchBob.kind, "account-switch");
  await dev.engine.resolveMerge("use-new-account", switchBob.revision);
  await dev.engine.whenIdle();

  // Device now holds Bob's data, and same-att fetches Bob's bytes (NOT Alice's cached bytes!)
  assert.equal(dev.store.projects[0].name, "Bob Project");
  assert.equal(dev.store.projects[0].todos[0].title, "Bob Secret");
  const bobBlob = await dev.engine.ensureAttachment("same-att");
  assert.deepEqual([...new Uint8Array(await bobBlob.arrayBuffer())], [...bytesB]);
  assert.equal(readOutbox(sharedStorage).outbox.entries.length, 0);

  // B-O-03: Even when Bob's outbox is EMPTY, signing in to Carol MUST NOT silently wipe Bob!
  dev.engine.stop();
  await dev.engine.start({ userId: "carol", remote: carolRemote });
  const switchCarol = dev.engine.getPendingMerge();
  assert.equal(switchCarol.kind, "account-switch");
  assert.equal(switchCarol.unsyncedCount, 0);
  assert.match(switchCarol.message, /This device has data from another account/);
  assert.equal(switchCarol.confirmLabel, "Use the new account");
  // Bob's ledger and cached image are still intact before explicit confirm!
  assert.equal(dev.store.projects[0].name, "Bob Project");
  assert.ok(await sharedAtt.get("same-att"));
  const bobBackup = await switchCarol.prepareBackup();
  assert.equal(parseBackupBundle(bobBackup.json).projects[0].name, "Bob Project");

  // Never wipe while isDirty() (e.g. open editor/draft); defer instead!
  dirty = true;
  const deferredRes = await dev.engine.resolveMerge("use-new-account", switchCarol.revision);
  assert.equal(deferredRes.applied, false);
  assert.equal(deferredRes.deferred, true);
  assert.equal(deferredRes.dirtyDeferred, true);
  assert.equal(dev.store.projects[0].name, "Bob Project");
  assert.equal(readOutbox(sharedStorage).outbox.owner, "bob");
  assert.ok(await sharedAtt.get("same-att"));

  // Once draft closes, confirming "use-new-account" succeeds and switches cleanly to Carol with ZERO leak!
  dirty = false;
  const confirmCarol = await dev.engine.resolveMerge("use-new-account", switchCarol.revision);
  assert.equal(confirmCarol.applied, true);
  await dev.engine.whenIdle();
  assert.equal(dev.store.projects.length, 1);
  assert.equal(dev.store.projects[0].name, "Default");
  assert.equal(dev.store.projects[0].todos.length, 0);
  assert.equal(server.inspect("carol").tasks.length, 0);
  assert.equal(server.inspect("carol").blobIds.length, 0);
  assert.equal(await sharedAtt.get("same-att"), null);

  // Strengthened delayed ack + delayed download test:
  // Start BOTH a paused pushRows AND a paused downloadBlob under Carol, then switch completely to Bob,
  // queue a Bob edit, and THEN let Carol's old ack and download land -> Bob's ledger, outbox, and blobs are untouched!
  const carolBytes = new Uint8Array([7, 7, 7, 7]);
  server.injectRow("carol", "tasks", {
    id: "carol-img-t",
    project_id: dev.store.projects[0].id,
    title: "Carol image task",
    description: "",
    due_date: "",
    priority: "medium",
    completed: false,
    created_at: "2026-11-26T10:00:00.000Z",
    attachments: [makeAttachmentMeta("same-att", carolBytes)],
    position: 0,
    deleted: false,
  });
  await server.injectBlob("carol", "same-att", new Blob([carolBytes], { type: "image/webp" }));
  await dev.syncNow();
  assert.equal(await sharedAtt.get("same-att"), null);

  const pushGate = carolRemote.pauseNext("pushRows");
  const dlGate = carolRemote.pauseNext("downloadBlob");
  dev.store.mutate("Carol late edit", (p) =>
    addTodoToProject(p[0], { ...createTodo({ title: "Carol late" }), id: "t-carol-late" }),
  );
  const carolPassP = dev.syncNow();
  const carolDlP = dev.engine.ensureAttachment("same-att");
  await Promise.all([pushGate.started, dlGate.started]);

  // Switch accounts completely from Carol -> Bob while Carol's push & download are STILL in flight!
  const bobRemote2 = server.connect("bob");
  await dev.engine.start({ userId: "bob", remote: bobRemote2 });
  const switchBackToBob = dev.engine.getPendingMerge();
  assert.equal(switchBackToBob.kind, "account-switch");
  await dev.engine.resolveMerge("use-new-account", switchBackToBob.revision);
  await dev.engine.whenIdle();
  assert.equal(dev.store.projects[0].name, "Bob Project");

  // Bob goes offline and queues an edit of his own + downloads Bob's bytes for "same-att"
  const bobFreshBlob = await dev.engine.ensureAttachment("same-att");
  assert.deepEqual([...new Uint8Array(await bobFreshBlob.arrayBuffer())], [...bytesB]);
  dev.scheduler.setOnline(false);
  bobRemote2.disconnect();
  dev.store.mutate("Bob offline edit", (p) =>
    updateTodo(p[0].todos[0], { title: "Bob Pending Edit" }),
  );
  const bobLedgerBefore = JSON.stringify(dev.store.projects);
  const bobOutboxBefore = sharedStorage.getItem(OUTBOX_KEY);

  // Now release Carol's delayed pushRows ack AND Carol's delayed downloadBlob!
  pushGate.release();
  dlGate.release();
  await Promise.all([carolPassP, carolDlP]);
  await flushMicrotasks();

  // Bob's ledger, outbox, status owner, and same-att bytes MUST be 100% unchanged!
  assert.equal(JSON.stringify(dev.store.projects), bobLedgerBefore);
  assert.equal(sharedStorage.getItem(OUTBOX_KEY), bobOutboxBefore);
  assert.equal(readOutbox(sharedStorage).outbox.owner, "bob");
  assert.equal(readOutbox(sharedStorage).outbox.entries.length, 1);
  const bobBlobAfter = await sharedAtt.get("same-att");
  assert.deepEqual([...new Uint8Array(await bobBlobAfter.arrayBuffer())], [...bytesB]);

  dev.destroy();
});

// ============================================================================
// Scenarios 27–30: Web Locks, Missing Web Locks, Cross-Tab Refresh & Dirty Tabs
// ============================================================================

test("Scenario 27: Web Lock contention — one subscription/poll, follower outbox wakes leader, follower takes over after release", async () => {
  const server = createMemoryServer();
  const sharedStorage = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([{ id: "p1", name: "Work", todos: [] }]),
  });
  const sharedLocks = createFakeLocks();
  const schedA = createFakeScheduler();
  const schedB = createFakeScheduler();

  const storageA = sharedStorage.makePeer((e) => schedA.emit("storage", e));
  const storageB = sharedStorage.makePeer((e) => schedB.emit("storage", e));

  const tabA = createDevice({ server, storage: storageA, scheduler: schedA, locks: sharedLocks });
  const tabB = createDevice({ server, storage: storageB, scheduler: schedB, locks: sharedLocks });

  await tabA.start();
  await tabB.start();

  // Only Tab A is leader and subscribed; Tab B is follower mirroring status!
  assert.equal(tabA.engine.getIsLeader(), true);
  assert.equal(tabB.engine.getIsLeader(), false);
  assert.equal(server.inspect("user-a").subscriberCount, 1);
  assert.equal(tabB.engine.getStatus().phase, "synced");

  // Follower writes an outbox edit -> outbox storage notification wakes leader after 1 s debounce!
  tabB.store.mutate("From follower", (p) =>
    addTodoToProject(p[0], { ...createTodo({ title: "Follower task" }), id: "t-fol" }),
  );
  await schedA.advanceBy(1000);
  await tabA.engine.whenIdle();
  assert.equal(server.inspect("user-a").tasks.length, 1);
  assert.equal(server.inspect("user-a").tasks[0].id, "t-fol");

  // Leader releases leadership (stop) -> Follower immediately takes over leadership & subscribes!
  tabA.engine.stop();
  await flushMicrotasks();
  assert.equal(tabA.engine.getIsLeader(), false);
  assert.equal(tabB.engine.getIsLeader(), true);
  assert.equal(server.inspect("user-a").subscriberCount, 1);

  tabA.destroy();
  tabB.destroy();
  storageA.detach();
  storageB.detach();
});

test("Scenario 28 (Chief check: no IndexedDB lease fallback): missing Web Locks runs tab as leader and two such tabs converge without duplicates", async () => {
  const server = createMemoryServer();
  const dev1 = createDevice({
    server,
    locks: null,
    initialProjects: [{ id: "p1", name: "Shared", todos: [] }],
  });
  await dev1.start();
  assert.equal(dev1.engine.getIsLeader(), true);

  const dev2 = createDevice({ server, locks: null });
  await dev2.start();
  assert.equal(dev2.engine.getIsLeader(), true);

  dev1.store.mutate("Add A", (p) =>
    addTodoToProject(p[0], { ...createTodo({ title: "From tab 1" }), id: "t-a" }),
  );
  dev2.store.mutate("Add B", (p) =>
    addTodoToProject(p[0], { ...createTodo({ title: "From tab 2" }), id: "t-b" }),
  );

  await Promise.all([dev1.flushDebounce(), dev2.flushDebounce()]);
  await Promise.all([dev1.syncNow(), dev2.syncNow()]);

  assert.deepEqual(
    dev1.store.projects[0].todos.map((t) => t.id).sort(),
    ["t-a", "t-b"],
  );
  assert.deepEqual(
    dev2.store.projects[0].todos.map((t) => t.id).sort(),
    ["t-a", "t-b"],
  );
  assert.equal(server.inspect("user-a").tasks.length, 2);

  dev1.destroy();
  dev2.destroy();
});

test("Scenario 29 & 30 (AC8): clean follower refreshes verified sync write without banner & repairs views; dirty tab preserves drafts; unmarked/stale/clear keep banner", async () => {
  const server = createMemoryServer();
  const sharedStorage = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([
      {
        id: "p1",
        name: "Alpha",
        todos: [
          {
            id: "t1",
            title: "Original",
            description: "",
            dueDate: "2026-11-26",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [],
          },
        ],
      },
      { id: "p2", name: "Beta", todos: [] },
    ]),
  });
  const locks = createFakeLocks();
  const schedA = createFakeScheduler();
  const schedB = createFakeScheduler();
  const att = createAttachmentStore({ backend: createMemoryBackend() });

  const tabA = mountJsdomTab({ storage: sharedStorage, attachments: att, scheduler: schedA, locks });
  const tabB = mountJsdomTab({ storage: sharedStorage, attachments: att, scheduler: schedB, locks });
  const remoteA = server.connect("user-a");
  const remoteB = server.connect("user-a");

  try {
    await tabA.app.sync.start({ userId: "user-a", remote: remoteA });
    await tabB.app.sync.start({ userId: "user-a", remote: remoteB });
    await flushMicrotasks();

    // Open read-only focus dialog on t1 in clean follower Tab B
    tabB.activate();
    tabB.$('#tasks [data-action="focus"]').click();
    assert.equal(tabB.$("#focus-dialog").open, true);

    // Another device deletes t1 and p1, leaving p2 with t-new!
    server.injectRow("user-a", "tasks", {
      id: "t1",
      project_id: "p1",
      title: "Original",
      description: "",
      due_date: "2026-11-26",
      priority: "medium",
      completed: false,
      created_at: "2026-11-26T10:00:00.000Z",
      attachments: [],
      position: 0,
      deleted: true,
    });
    server.injectRow("user-a", "projects", {
      id: "p1",
      name: "Alpha",
      position: 0,
      deleted: true,
    });
    server.injectRow("user-a", "tasks", {
      id: "t-new",
      project_id: "p2",
      title: "Arrived cleanly",
      description: "",
      due_date: "2026-11-26",
      priority: "high",
      completed: false,
      created_at: "2026-11-26T10:05:00.000Z",
      attachments: [],
      position: 0,
      deleted: false,
    });

    // Leader Tab A syncs -> writes ledger-sync-applied + todo-projects -> Tab B refreshes cleanly!
    tabA.activate();
    await tabA.app.sync.syncNow();
    await flushMicrotasks();

    tabB.activate();
    assert.equal(tabB.$("#storage-warning").hidden, true);
    assert.equal(tabB.$("#focus-dialog").open, false); // Stale read-only dialog closed!
    assert.equal(tabB.app.state.projectId, "p2"); // Stale project repaired!
    assert.match(tabB.$("#tasks").textContent, /Arrived cleanly/);
    assert.equal(readOutbox(sharedStorage).outbox.entries.length, 0); // No echo!

    // Scenario 30a: Dirty task editor in Tab B stays intact when sync write arrives!
    tabB.$("#tasks .task-title").click();
    assert.equal(tabB.$("#task-dialog").open, true);
    tabB.$("#edit-title").value = "Unsaved edit draft";

    server.injectRow("user-a", "tasks", {
      id: "t-new",
      project_id: "p2",
      title: "Remote overwrite",
      description: "",
      due_date: "2026-11-26",
      priority: "high",
      completed: false,
      created_at: "2026-11-26T10:05:00.000Z",
      attachments: [],
      position: 0,
      deleted: false,
    });
    tabA.activate();
    await tabA.app.sync.syncNow();
    await flushMicrotasks();

    tabB.activate();
    assert.equal(tabB.$("#storage-warning").hidden, false);
    assert.equal(tabB.$("#edit-title").value, "Unsaved edit draft");
    // Stale submit is blocked
    tabB.$("#task-form").dispatchEvent(
      new tabB.dom.window.Event("submit", { bubbles: true, cancelable: true }),
    );
    assert.equal(tabB.$("#task-dialog").open, true);

    // Scenario 30b: Delayed/out-of-order event never rolls a clean tab back
    tabA.activate();
    const staleOldValue = JSON.stringify([{ id: "ancient", name: "Ancient", todos: [] }]);
    tabA.dom.window.dispatchEvent(
      new tabA.dom.window.StorageEvent("storage", {
        key: STORAGE_KEY,
        newValue: staleOldValue,
      }),
    );
    assert.equal(tabA.$("#storage-warning").hidden, true);
    assert.equal(tabA.app.store.projects[0].id, "p2");

    // Scenario 30c: Unmarked write & mismatched/stale hash trigger conflict banner and release leadership
    const manualValue = JSON.stringify([{ id: "manual", name: "Manual", todos: [] }]);
    sharedStorage.setItem(STORAGE_KEY, manualValue);
    tabA.dom.window.dispatchEvent(
      new tabA.dom.window.StorageEvent("storage", {
        key: STORAGE_KEY,
        newValue: manualValue,
      }),
    );
    assert.equal(tabA.$("#storage-warning").hidden, false);
    // Leader released leadership on entering conflict!
    assert.equal(tabA.app.sync.getIsLeader(), false);

    // Scenario 30d: Dirty leader tab defers remote pull without overwriting draft or advancing cursor
    const dirtySched = createFakeScheduler();
    let leaderDirty = false;
    const dirtyServer = createMemoryServer();
    const dirtyDev = createDevice({
      server: dirtyServer,
      scheduler: dirtySched,
      isDirty: () => leaderDirty,
      initialProjects: [{ id: "p-dirty", name: "Keep", todos: [] }],
    });
    await dirtyDev.start();
    leaderDirty = true;
    dirtyServer.injectRow("user-a", "projects", {
      id: "p-dirty",
      name: "Remote Change",
      position: 0,
      deleted: false,
    });
    await dirtyDev.syncNow();
    assert.equal(dirtyDev.store.projects[0].name, "Keep"); // Draft protected!
    assert.equal(dirtyDev.engine.getStatus().phase, "error");
    // Once draft closes, remote change applies from preserved cursor!
    leaderDirty = false;
    await dirtyDev.syncNow();
    assert.equal(dirtyDev.store.projects[0].name, "Remote Change");
    assert.equal(dirtyDev.engine.getStatus().phase, "synced");
    dirtyDev.destroy();

    // Clear event (key: null) triggers conflict banner on a fresh tab
    const schedC = createFakeScheduler();
    const tabC = mountJsdomTab({ storage: sharedStorage, attachments: att, scheduler: schedC, locks });
    try {
      tabC.activate();
      tabC.dom.window.dispatchEvent(
        new tabC.dom.window.StorageEvent("storage", { key: null, newValue: null }),
      );
      assert.equal(tabC.$("#storage-warning").hidden, false);
    } finally {
      tabC.destroy();
    }
  } finally {
    tabA.destroy();
    tabB.destroy();
  }
});

// ============================================================================
// Scenarios 31–36: Startup GC, Lazy Download, Triggers/Backoff, Orphan Restore,
// Corrupt State, Import Attachment ID Remapping
// ============================================================================

test("Scenario 31 (AC9): startup GC preserves >24h pending/tombstone/in-flight blobs, deletes eligible orphan, and skips on corrupt outbox", async () => {
  const now = new Date("2026-11-28T10:00:00.000Z");
  const oldIso = new Date(now.getTime() - DEFAULT_GC_GRACE_MS - 3600_000).toISOString();
  const storage = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([{ id: "p1", name: "Work", todos: [] }]),
    [OUTBOX_KEY]: JSON.stringify({
      version: 1,
      owner: "user-a",
      entries: [
        {
          table: "tasks",
          id: "t-del",
          rev: "r1",
          tombstone: {
            id: "t-del",
            project_id: "p1",
            title: "Deleted",
            description: "",
            due_date: "",
            priority: "medium",
            completed: false,
            created_at: "",
            attachments: [makeAttachmentMeta("att-tomb", new Uint8Array([1]))],
            position: 0,
            deleted: true,
          },
        },
      ],
      pendingUploads: ["att-pending"],
    }),
  });
  const backend = createMemoryBackend({
    initial: [
      ["att-pending", new Blob([new Uint8Array([1])], { type: "image/webp" }), oldIso],
      ["att-tomb", new Blob([new Uint8Array([2])], { type: "image/webp" }), oldIso],
      ["att-orphan", new Blob([new Uint8Array([3])], { type: "image/webp" }), oldIso],
    ],
  });
  const att = createAttachmentStore({ backend });
  const sched = createFakeScheduler(now.getTime());
  const tab = mountJsdomTab({
    storage,
    attachments: att,
    scheduler: sched,
    locks: createFakeLocks(),
    now: () => now,
  });
  try {
    await tab.app.startupReady;
    assert.deepEqual((await att.keys()).sort(), ["att-pending", "att-tomb"]);
  } finally {
    tab.destroy();
  }

  // Corrupt outbox causes startup GC to skip completely (even for old orphans!)
  const corruptStorage = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([{ id: "p1", name: "Work", todos: [] }]),
    [OUTBOX_KEY]: "{corrupt",
  });
  const backend2 = createMemoryBackend({
    initial: [["att-old", new Blob([new Uint8Array([1])], { type: "image/webp" }), oldIso]],
  });
  const att2 = createAttachmentStore({ backend: backend2 });
  const tab2 = mountJsdomTab({
    storage: corruptStorage,
    attachments: att2,
    scheduler: sched,
    locks: createFakeLocks(),
    now: () => now,
  });
  try {
    await tab2.app.startupReady;
    assert.deepEqual(await att2.keys(), ["att-old"]);
  } finally {
    tab2.destroy();
  }
});

test("Scenario 32 (AC9): ensureAttachment coalesces concurrent misses, reads local second time, distinguishes offline/denied/missing, and fences sign-out", async () => {
  const server = createMemoryServer();
  const imgBytes = new Uint8Array([11, 22, 33, 44, 55]);
  server.injectRow("user-a", "projects", { id: "p1", name: "Work", position: 0, deleted: false });
  server.injectRow("user-a", "tasks", {
    id: "t1",
    project_id: "p1",
    title: "Has images",
    description: "",
    due_date: "",
    priority: "medium",
    completed: false,
    created_at: "2026-11-26T10:00:00.000Z",
    attachments: [
      makeAttachmentMeta("att-1", imgBytes),
      makeAttachmentMeta("att-absent", new Uint8Array([1, 2])),
      makeAttachmentMeta("att-race", imgBytes),
    ],
    position: 0,
    deleted: false,
  });
  await server.injectBlob("user-a", "att-1", new Blob([imgBytes], { type: "image/webp" }));
  await server.injectBlob("user-a", "att-race", new Blob([imgBytes], { type: "image/webp" }));

  const phone = createDevice({ server });
  await phone.start();

  // Pull does NOT eagerly download any blob!
  assert.equal(phone.remote.getTrace().filter((e) => e.method === "downloadBlob").length, 0);
  assert.equal(await phone.attachments.get("att-1"), null);

  // Two concurrent view requests coalesce to ONE downloadBlob call!
  phone.remote.clearTrace();
  const [b1, b2] = await Promise.all([
    phone.engine.ensureAttachment("att-1"),
    phone.engine.ensureAttachment("att-1"),
  ]);
  assert.ok(b1 && b2);
  assert.equal(phone.remote.getTrace().filter((e) => e.method === "downloadBlob").length, 1);

  // Second view reads locally with zero remote calls!
  phone.remote.clearTrace();
  const localHit = await phone.engine.ensureAttachment("att-1");
  assert.deepEqual([...new Uint8Array(await localHit.arrayBuffer())], [...imgBytes]);
  assert.equal(phone.remote.getTrace().filter((e) => e.method === "downloadBlob").length, 0);

  // Remote absence returns null
  assert.equal(await phone.engine.ensureAttachment("att-absent"), null);

  // Offline throws distinguishable offline error
  phone.scheduler.setOnline(false);
  await assert.rejects(
    () => phone.engine.ensureAttachment("att-race"),
    (err) => err.code === "offline",
  );
  phone.scheduler.setOnline(true);

  // Access denied throws distinguishable access_denied error
  phone.remote.failNext("downloadBlob", new SyncError("access_denied", "Forbidden"));
  await assert.rejects(
    () => phone.engine.ensureAttachment("att-race"),
    (err) => err.code === "access_denied",
  );

  // Sign-out while download is in flight: does NOT persist bytes and preserves metadata!
  const gate = phone.remote.pauseNext("downloadBlob");
  const dlP = phone.engine.ensureAttachment("att-race");
  await gate.started;
  phone.engine.stop();
  gate.release();
  assert.equal(await dlP, null);
  assert.equal(await phone.attachments.get("att-race"), null);
  assert.ok(
    phone.store.projects[0].todos[0].attachments.some((a) => a.id === "att-race"),
  );

  // B-O-05: Sign-out while attachments.put is in flight -> re-checks session after put and deletes stale blob!
  const baseAtt = createAttachmentStore({ backend: createMemoryBackend() });
  let releasePut;
  let putStarted;
  const putStartedP = new Promise((r) => {
    putStarted = r;
  });
  const putWaitP = new Promise((r) => {
    releasePut = r;
  });
  const slowPutAtt = {
    ...baseAtt,
    async put(id, blob) {
      putStarted();
      await putWaitP;
      return baseAtt.put(id, blob);
    },
  };
  const phone2 = createDevice({ server, attachments: slowPutAtt });
  await phone2.start();
  const putRaceP = phone2.engine.ensureAttachment("att-race");
  await putStartedP;
  phone2.engine.stop();
  releasePut();
  assert.equal(await putRaceP, null);
  assert.equal(await baseAtt.get("att-race"), null);

  phone2.destroy();
  phone.destroy();
});

test("Scenario 33 (AC7): trigger storm, exponential backoff cap (1..60 s), retry deadline, manual syncNow, and zero activity after stop/destroy", async () => {
  const server = createMemoryServer();
  const dev = createDevice({
    server,
    initialProjects: [{ id: "p1", name: "Work", todos: [] }],
  });
  await dev.start();
  assert.equal(dev.engine.getStatus().phase, "synced");

  // Debounce coalesces rapid edits into 1 push after 1 s
  dev.remote.clearTrace();
  dev.store.mutate("Edit 1", (p) => addTodoToProject(p[0], { ...createTodo({ title: "A" }), id: "t1" }));
  await dev.scheduler.advanceBy(500);
  dev.store.mutate("Edit 2", (p) => updateTodo(p[0].todos[0], { title: "B" }));
  await dev.scheduler.advanceBy(500); // Only 500ms since last edit -> NOT pushed yet!
  assert.equal(dev.remote.getTrace().filter((e) => e.method === "pushRows").length, 0);
  await dev.scheduler.advanceBy(500); // Now 1000ms since last edit -> pushed once!
  await dev.engine.whenIdle();
  assert.equal(dev.remote.getTrace().filter((e) => e.method === "pushRows").length, 1);

  // Backoff progression: 1s, 2s, 4s, 8s, 16s, 32s, 60s (capped!)
  const delays = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000];
  dev.store.mutate("Fail edit", (p) => updateTodo(p[0].todos[0], { title: "Will retry" }));
  for (let i = 0; i < delays.length + 1; i++) {
    dev.remote.failNext("pushRows", new SyncError("transient", "Down"));
  }
  await dev.flushDebounce();
  assert.equal(dev.engine.getStatus().phase, "error");

  for (const expectedDelay of delays) {
    dev.remote.clearTrace();
    // Focus / visible / hints BEFORE retry deadline must obey retry deadline!
    await dev.scheduler.advanceBy(expectedDelay - 1);
    dev.scheduler.emit("focus");
    dev.scheduler.setVisible(true);
    await flushMicrotasks();
    assert.equal(dev.remote.getTrace().filter((e) => e.method === "pushRows").length, 0);

    // At exact deadline, retry fires!
    await dev.scheduler.advanceBy(1);
    await dev.engine.whenIdle();
    assert.equal(dev.remote.getTrace().filter((e) => e.method === "pushRows").length, 1);
  }

  // Manual syncNow bypasses retry deadline and succeeds (resets backoff)
  await dev.syncNow();
  assert.equal(dev.engine.getStatus().phase, "synced");

  // 60 s poll fires cleanly
  dev.remote.clearTrace();
  await dev.scheduler.advanceBy(60_000);
  await dev.engine.whenIdle();
  assert.ok(dev.remote.getTrace().filter((e) => e.method === "pullSince").length >= 2);

  // Stop cancels ALL timers, subscriptions, and ignores triggers -> zero activity!
  dev.engine.stop();
  assert.equal(dev.scheduler.pendingCount(), 0);
  assert.equal(server.inspect("user-a").subscriberCount, 0);
  dev.remote.clearTrace();
  await dev.scheduler.advanceBy(120_000);
  dev.scheduler.emit("focus");
  dev.scheduler.emit("online");
  await flushMicrotasks();
  assert.equal(dev.remote.getTrace().length, 0);

  dev.destroy();
});

test("Scenario 34 (Chief decision #2) & 35: sparse positions preserved, deleted parent with live child restores parent live, invalid remote row stalls safely, and corrupt local state stops sync", async () => {
  const server = createMemoryServer();
  server.injectRow("user-a", "projects", { id: "p1", name: "Work", position: 10, deleted: false });
  server.injectRow("user-a", "tasks", {
    id: "t-b",
    project_id: "p1",
    title: "B",
    description: "",
    due_date: "",
    priority: "medium",
    completed: false,
    created_at: "",
    attachments: [],
    position: 20,
    deleted: false,
  });
  server.injectRow("user-a", "tasks", {
    id: "t-a",
    project_id: "p1",
    title: "A",
    description: "",
    due_date: "",
    priority: "medium",
    completed: false,
    created_at: "",
    attachments: [],
    position: 20,
    deleted: false,
  });

  const dev = createDevice({ server });
  await dev.start();
  // Tied position 20 sorts deterministically by bytewise UTF-8 ID: t-a before t-b
  assert.deepEqual(
    dev.store.projects[0].todos.map((t) => t.id),
    ["t-a", "t-b"],
  );

  // Editing title of t-b preserves its sparse position 20 and does NOT emit normalization write for t-a!
  dev.store.mutate("Edit title", (p) => updateTodo(p[0].todos[1], { title: "B edited" }));
  assert.deepEqual(
    readOutbox(dev.storage).outbox.entries.map((e) => e.id),
    ["t-b"],
  );
  await dev.flushDebounce();
  assert.equal(server.inspect("user-a").tasks.find((t) => t.id === "t-b").position, 20);

  // Chief decision #2: Deleted parent with a live child -> full rescan then RESTORE parent live!
  server.injectRow("user-a", "projects", { id: "p1", name: "Work", position: 10, deleted: true });
  await dev.syncNow();
  assert.equal(dev.engine.getStatus().phase, "synced");
  assert.equal(dev.store.projects[0].id, "p1");
  assert.equal(dev.store.projects[0].todos.length, 2);
  // Restored parent pushed live back to server!
  assert.equal(server.inspect("user-a").projects.find((p) => p.id === "p1").deleted, false);

  // Invalid remote row stalls safely without advancing cursor, preserves local ledger, and resumes once fixed!
  const beforeTitle = dev.store.projects[0].todos[0].title;
  server.injectRow(
    "user-a",
    "tasks",
    {
      user_id: "user-a",
      id: "t-bad",
      project_id: "p1",
      title: "Bad priority",
      description: "",
      due_date: "",
      priority: "URGENT_INVALID",
      completed: false,
      created_at: "",
      attachments: [],
      position: 30,
      deleted: false,
    },
    { updated_at: "2026-11-26T12:00:00.000000Z", raw: true },
  );
  await dev.syncNow();
  assert.equal(dev.engine.getStatus().phase, "error");
  assert.equal(dev.store.projects[0].todos[0].title, beforeTitle);
  assert.equal(dev.store.projects[0].todos.some((t) => t.id === "t-bad"), false);

  // Fix bad row -> resumes from old cursor and applies cleanly!
  server.injectRow(
    "user-a",
    "tasks",
    {
      id: "t-bad",
      project_id: "p1",
      title: "Fixed priority",
      description: "",
      due_date: "",
      priority: "high",
      completed: false,
      created_at: "",
      attachments: [],
      position: 30,
      deleted: false,
    },
    { updated_at: "2026-11-26T12:00:00.000000Z" },
  );
  await dev.syncNow();
  assert.equal(dev.engine.getStatus().phase, "synced");
  assert.equal(dev.store.projects[0].todos.some((t) => t.id === "t-bad"), true);
  dev.destroy();

  // Scenario 35: Corrupt local ledger, corrupt outbox, or corrupt sync state stops sync cleanly
  // preserving raw bytes AND making ZERO remote calls (even on syncNow/online/timers)!
  const corruptLedgerDev = createDevice({ server, initialProjects: "{not-json" });
  await corruptLedgerDev.start();
  await corruptLedgerDev.syncNow();
  corruptLedgerDev.scheduler.setOnline(false);
  corruptLedgerDev.scheduler.setOnline(true);
  await corruptLedgerDev.scheduler.advanceBy(120_000);
  assert.equal(corruptLedgerDev.engine.getStatus().phase, "error");
  assert.equal(corruptLedgerDev.storage.getItem(STORAGE_KEY), "{not-json");
  assert.deepEqual(corruptLedgerDev.remote.getTrace(), []);
  corruptLedgerDev.destroy();

  const corruptOutboxStorage = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([{ id: "p1", name: "Work", todos: [] }]),
    [OUTBOX_KEY]: JSON.stringify({ version: 999, bad: true }),
  });
  const corruptOutboxDev = createDevice({ server, storage: corruptOutboxStorage });
  await corruptOutboxDev.start();
  await corruptOutboxDev.syncNow();
  corruptOutboxDev.scheduler.setOnline(false);
  corruptOutboxDev.scheduler.setOnline(true);
  await corruptOutboxDev.scheduler.advanceBy(120_000);
  assert.equal(corruptOutboxDev.engine.getStatus().phase, "error");
  assert.equal(corruptOutboxStorage.getItem(OUTBOX_KEY), JSON.stringify({ version: 999, bad: true }));
  assert.equal(readOutboxProtectedAttachmentIds(corruptOutboxStorage), null);
  assert.deepEqual(corruptOutboxDev.remote.getTrace(), []);
  corruptOutboxDev.destroy();

  const corruptStateStorage = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([{ id: "p1", name: "Work", todos: [] }]),
    [`${STATE_KEY_PREFIX}user-a`]: "{corrupt-state",
  });
  const corruptStateDev = createDevice({ server, storage: corruptStateStorage });
  await corruptStateDev.start();
  await corruptStateDev.syncNow();
  corruptStateDev.scheduler.setOnline(false);
  corruptStateDev.scheduler.setOnline(true);
  await corruptStateDev.scheduler.advanceBy(120_000);
  assert.equal(corruptStateDev.engine.getStatus().phase, "error");
  assert.equal(corruptStateStorage.getItem(`${STATE_KEY_PREFIX}user-a`), "{corrupt-state");
  assert.deepEqual(corruptStateDev.remote.getTrace(), []);
  corruptStateDev.destroy();
});

test("B-O-02: unqueued local rows (Opus probe: sync:null mount, older tab, or reconcile) are queued as upserts and never dropped; data beats delete", async () => {
  const server = createMemoryServer();
  const shared = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([{ id: "p1", name: "Work", todos: [] }]),
  });

  // 1. Linked device syncs two tasks so outbox is empty and known rows are saved
  const dev = createDevice({ server, storage: shared });
  await dev.start();
  const syncedTask = { ...createTodo({ title: "synced" }), id: "t-synced" };
  const keepTask = { ...createTodo({ title: "never infer delete" }), id: "t-keep" };
  dev.store.mutate("add", (p) => {
    addTodoToProject(p[0], syncedTask);
    addTodoToProject(p[0], keepTask);
  });
  await dev.flushDebounce();
  assert.equal(readOutbox(shared).outbox.owner, "user-a");
  assert.equal(readOutbox(shared).outbox.entries.length, 0);
  dev.destroy();

  // 2. Signed-out mount with no engine (sync: null / older-build tab): plain saveProjects
  // Adds a task, edits an existing task, adds a project, AND removes t-keep without an outbox entry!
  const plain = createStore(readProjects(shared).projects, {
    save: (p) => saveProjects(p, shared),
  });
  plain.mutate("offline add", (p) =>
    addTodoToProject(p[0], createTodo({ title: "WRITTEN WHILE SIGNED OUT" })),
  );
  plain.mutate("offline edit", (p) =>
    updateTodo(p[0].todos.find((t) => t.id === "t-synced"), { title: "EDITED WITHOUT ENGINE" }),
  );
  plain.mutate("offline add project", (p) => {
    p.push({ id: "p-extra", name: "Offline Project", todos: [] });
  });
  plain.mutate("offline delete without engine", (p) => removeTodoFromProject(p[0], "t-keep"));
  assert.equal(readOutbox(shared).outbox.owner, "user-a");
  assert.equal(readOutbox(shared).outbox.entries.length, 0);

  // 3. Sign back in to the same linked account:
  //    - unqueued add, edit, and new project MUST survive & push to server
  //    - missing local t-keep MUST NOT infer a delete (data beats delete -> restored from server!)
  const dev2 = createDevice({ server, storage: shared });
  await dev2.start();
  await dev2.engine.whenIdle();

  const localTitles = dev2.store.projects[0].todos.map((t) => t.title);
  const serverTitles = server
    .inspect("user-a")
    .tasks.filter((t) => !t.deleted)
    .map((t) => t.title);
  assert.ok(localTitles.includes("WRITTEN WHILE SIGNED OUT"));
  assert.ok(localTitles.includes("EDITED WITHOUT ENGINE"));
  assert.ok(localTitles.includes("never infer delete"));
  assert.ok(serverTitles.includes("WRITTEN WHILE SIGNED OUT"));
  assert.ok(serverTitles.includes("EDITED WITHOUT ENGINE"));
  assert.ok(serverTitles.includes("never infer delete"));
  assert.ok(dev2.store.projects.some((p) => p.id === "p-extra"));
  assert.ok(server.inspect("user-a").projects.some((p) => p.id === "p-extra" && !p.deleted));

  // 4. Also verify mid-session reconcile (pullAndApply) picks up an unqueued local row
  //    (e.g. written during a temporary corrupt-outbox fallback then repaired).
  const lateTask = { ...createTodo({ title: "UNQUEUED BEFORE RECONCILE" }), id: "t-reconcile" };
  const mutated = structuredClone(dev2.store.projects);
  mutated[0].todos.push(lateTask);
  saveProjects(mutated, shared);
  dev2.store.refreshExternal(mutated, { dismissUndo: false });
  assert.equal(readOutbox(shared).outbox.entries.length, 0);

  await dev2.syncNow();
  await dev2.engine.whenIdle();
  assert.ok(dev2.store.projects[0].todos.some((t) => t.id === "t-reconcile"));
  assert.ok(
    server.inspect("user-a").tasks.some((t) => t.id === "t-reconcile" && !t.deleted),
  );

  dev2.destroy();
});

test("Scenario 36: prepareImportAttachments remaps same-size different bytes & ambiguous remote IDs while reusing identical bytes", async () => {
  const bytesOrig = new Uint8Array([1, 2, 3, 4]);
  const bytesDiffSameSize = new Uint8Array([4, 3, 2, 1]);
  const attStore = createAttachmentStore({
    backend: createMemoryBackend({
      initial: [
        ["att-same", new Blob([bytesOrig], { type: "image/webp" })],
        ["att-diff", new Blob([bytesOrig], { type: "image/webp" })],
      ],
    }),
  });

  const projects = [
    {
      id: "p1",
      name: "Imp",
      todos: [
        {
          id: "t1",
          title: "Images",
          attachments: [
            makeAttachmentMeta("att-same", bytesOrig),
            makeAttachmentMeta("att-diff", bytesDiffSameSize),
            makeAttachmentMeta("att-remote-only", bytesDiffSameSize),
          ],
        },
      ],
    },
  ];
  const files = {
    "att-same": { type: "image/webp", bytes: bytesOrig },
    "att-diff": { type: "image/webp", bytes: bytesDiffSameSize },
    "att-remote-only": { type: "image/webp", bytes: bytesDiffSameSize },
  };

  const prepared = await prepareImportAttachments({
    projects,
    files,
    attachmentStore: attStore,
    isAmbiguousAttachmentId: (id) => id === "att-remote-only",
  });

  // Identical bytes reused; different same-size bytes & ambiguous remote-only ID remapped!
  assert.equal(prepared.reused.has("att-same"), true);
  assert.equal(prepared.remapped.has("att-diff"), true);
  assert.equal(prepared.remapped.has("att-remote-only"), true);
  const outIds = prepared.projects[0].todos[0].attachments.map((a) => a.id);
  assert.equal(outIds[0], "att-same");
  assert.notEqual(outIds[1], "att-diff");
  assert.notEqual(outIds[2], "att-remote-only");
  assert.ok(prepared.files[outIds[1]]);
  assert.ok(prepared.files[outIds[2]]);
});

// ============================================================================
// Offline Demo (F005b end-to-end offline multi-device walkthrough)
// ============================================================================

test("F005b Offline Demo: PC image task -> phone lazy view -> phone offline edit & reload -> reconnect -> PC delete & Undo", async () => {
  const server = createMemoryServer();
  const screenshotBytes = new Uint8Array([82, 73, 70, 70, 42, 43, 44, 45]);

  // 1. PC signs in with existing ledger and adds a task with an image
  const pcAtt = createAttachmentStore({
    backend: createMemoryBackend({
      initial: [["stream-shot", new Blob([screenshotBytes], { type: "image/webp" })]],
    }),
  });
  const pc = createDevice({
    server,
    attachments: pcAtt,
    initialProjects: [{ id: "p-stream", name: "Stream Prep", todos: [] }],
  });
  await pc.start();

  const imgTask = {
    ...createTodo({ title: "Check overlay screenshot", dueDate: "2026-11-26", priority: "high" }),
    id: "t-shot",
    attachments: [makeAttachmentMeta("stream-shot", screenshotBytes)],
  };
  pc.store.mutate("Task added", (p) => addTodoToProject(p[0], imgTask));
  await pc.flushDebounce();

  // 2. Phone opens fresh, signs in, pulls metadata (no eager image download), then views image on demand
  const phoneStorage = createFakeStorage();
  const phoneAtt = createAttachmentStore({ backend: createMemoryBackend() });
  let phone = createDevice({ server, storage: phoneStorage, attachments: phoneAtt });
  await phone.start();
  assert.equal(phone.store.projects[0].todos[0].id, "t-shot");
  assert.equal(await phoneAtt.get("stream-shot"), null); // Lazy: not downloaded yet!

  const viewedBlob = await phone.engine.ensureAttachment("stream-shot");
  assert.ok(viewedBlob);
  assert.deepEqual([...new Uint8Array(await viewedBlob.arrayBuffer())], [...screenshotBytes]);

  // 3. Disconnect phone, complete the task, and add another task
  phone.scheduler.setOnline(false);
  phone.remote.disconnect();
  phone.store.mutate("Task completed", (p) => toggleComplete(p[0].todos[0]));
  const phoneAdded = {
    ...createTodo({ title: "Post going-live link", dueDate: "2026-11-26" }),
    id: "t-phone",
  };
  phone.store.mutate("Task added", (p) => addTodoToProject(p[0], phoneAdded));
  assert.equal(phone.engine.getStatus().phase, "offline");
  assert.equal(phone.engine.getStatus().waiting, 2);

  // 4. Reload phone while still offline, then reconnect
  phone.destroy();
  const phoneSched2 = createFakeScheduler();
  phoneSched2.setOnline(false, { emit: false });
  phone = createDevice({
    server,
    storage: phoneStorage,
    attachments: phoneAtt,
    scheduler: phoneSched2,
  });
  await phone.start();
  assert.equal(phone.engine.getStatus().phase, "offline");
  assert.equal(phone.engine.getStatus().waiting, 2);

  phoneSched2.setOnline(true);
  await flushMicrotasks();
  await phone.engine.whenIdle();
  await pc.syncNow();

  assert.equal(pc.store.projects[0].todos.length, 2);
  assert.equal(pc.store.projects[0].todos[0].completed, true);
  assert.equal(pc.store.projects[0].todos[1].id, "t-phone");

  // 5. Delete and Undo on PC -> both devices converge identically with viewable bytes and zero waiting!
  pc.store.mutate("Task deleted", (p) => removeTodoFromProject(p[0], "t-shot"));
  await pc.flushDebounce();
  assert.equal(pc.store.undoAvailable, true);
  assert.equal(pc.store.undo(), "Task deleted");
  await pc.flushDebounce();
  await phone.syncNow();

  assert.equal(domainProjectsEqual(pc.store.projects, phone.store.projects), true);
  assert.deepEqual(
    pc.store.projects[0].todos.map((t) => t.id),
    ["t-shot", "t-phone"],
  );
  assert.equal(pc.engine.getStatus().phase, "synced");
  assert.equal(pc.engine.getStatus().waiting, 0);
  assert.equal(phone.engine.getStatus().phase, "synced");
  assert.equal(phone.engine.getStatus().waiting, 0);
  const phoneShotAgain = await phone.engine.ensureAttachment("stream-shot");
  assert.deepEqual([...new Uint8Array(await phoneShotAgain.arrayBuffer())], [...screenshotBytes]);

  // Verify trace shows image upload occurred before task push
  const pcTrace = pc.remote.getTrace();
  const firstUpload = pcTrace.findIndex((e) => e.method === "uploadBlob" && e.id === "stream-shot");
  const firstTaskPush = pcTrace.findIndex((e) => e.method === "pushRows" && e.table === "tasks");
  assert.ok(firstUpload !== -1 && firstTaskPush !== -1 && firstUpload < firstTaskPush);

  pc.destroy();
  phone.destroy();
});

// ============================================================================
// Fix Round 2 Regression & Mutant-Killing Tests (R2-B-01..05, F005c text note)
// ============================================================================

test("R2-B-01: ledger ahead of sync state must not re-push a pulled row over a newer edit", async () => {
  const server = createMemoryServer();
  const sA = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([{ id: "p1", name: "Work", todos: [] }]),
  });
  const A = createDevice({ server, storage: sA });
  await A.start();
  A.store.mutate("add", (p) =>
    addTodoToProject(p[0], { ...createTodo({ title: "v1" }), id: "t1" }),
  );
  await A.flushDebounce();
  const B = createDevice({ server });
  await B.start();
  await B.engine.whenIdle();
  await flushMicrotasks();
  if (B.merges.length) {
    await B.engine.resolveMerge("use-account", B.merges.at(-1).revision);
    await B.engine.whenIdle();
  }
  const orig = sA.setItem.bind(sA);
  let failState = false;
  sA.setItem = (k, v) => {
    if (k === STATE_KEY_PREFIX + "user-a" && failState) {
      throw new Error("QuotaExceededError");
    }
    return orig(k, v);
  };
  failState = true;
  B.store.mutate("edit", (p) =>
    updateTodo(
      p.flatMap((x) => x.todos).find((t) => t.id === "t1"),
      { title: "v2" },
    ),
  );
  await B.flushDebounce();
  await A.engine.whenIdle();
  await flushMicrotasks();
  // A: ledger has v2, recorded ledger hash matches v2, known t1 still v1, status "Could not save sync progress"
  assert.equal(A.store.projects[0].todos[0].title, "v2");
  assert.equal(A.engine.getStatus().phase, "error");
  assert.equal(
    JSON.parse(sA.getItem(LEDGER_HASH_KEY)).hash,
    hashLedgerText(sA.getItem(STORAGE_KEY)),
  );

  failState = false;
  B.store.mutate("edit", (p) =>
    updateTodo(
      p.flatMap((x) => x.todos).find((t) => t.id === "t1"),
      { title: "v3" },
    ),
  );
  await B.flushDebounce();
  await A.engine.whenIdle();
  await flushMicrotasks();
  await A.scheduler.advanceBy(120000);
  await A.engine.whenIdle();
  await flushMicrotasks();
  await A.syncNow();
  await A.engine.whenIdle();
  await flushMicrotasks();
  await B.syncNow();
  await B.engine.whenIdle();
  await flushMicrotasks();
  assert.equal(server.inspect("user-a").tasks.find((t) => t.id === "t1").title, "v3");
  assert.equal(A.store.projects[0].todos.find((t) => t.id === "t1").title, "v3");
  assert.equal(B.store.projects[0].todos.find((t) => t.id === "t1").title, "v3");

  // Reload-after-crash variant: state write fails on v4, tab reloads while B pushes v5 -> reload must not re-push v4!
  failState = true;
  B.store.mutate("edit", (p) =>
    updateTodo(
      p.flatMap((x) => x.todos).find((t) => t.id === "t1"),
      { title: "v4" },
    ),
  );
  await B.flushDebounce();
  await A.engine.whenIdle();
  await flushMicrotasks();
  assert.equal(A.store.projects[0].todos[0].title, "v4");
  A.destroy();

  failState = false;
  B.store.mutate("edit", (p) =>
    updateTodo(
      p.flatMap((x) => x.todos).find((t) => t.id === "t1"),
      { title: "v5" },
    ),
  );
  await B.flushDebounce();

  const A2 = createDevice({ server, storage: sA });
  await A2.start();
  await A2.engine.whenIdle();
  await flushMicrotasks();
  assert.equal(server.inspect("user-a").tasks.find((t) => t.id === "t1").title, "v5");
  assert.equal(A2.store.projects[0].todos.find((t) => t.id === "t1").title, "v5");

  A2.destroy();
  B.destroy();
});

test("R2-B-01: non-engine plain store write diverges from recorded ledger hash and is still picked up (B-O-02)", async () => {
  const server = createMemoryServer();
  const shared = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([{ id: "p1", name: "Work", todos: [] }]),
  });

  const dev = createDevice({ server, storage: shared });
  await dev.start();
  dev.store.mutate("seed", (p) =>
    addTodoToProject(p[0], { ...createTodo({ title: "Engine task" }), id: "t-eng" }),
  );
  await dev.flushDebounce();
  const engineHash = JSON.parse(shared.getItem(LEDGER_HASH_KEY)).hash;
  assert.equal(engineHash, hashLedgerText(shared.getItem(STORAGE_KEY)));
  dev.destroy();

  // Plain store (no engine) writes directly to STORAGE_KEY without touching LEDGER_HASH_KEY
  const plain = createStore(readProjects(shared).projects, {
    save: (p) => saveProjects(p, shared),
  });
  plain.mutate("plain add", (p) =>
    addTodoToProject(p[0], { ...createTodo({ title: "Plain store write" }), id: "t-plain" }),
  );
  assert.notEqual(
    hashLedgerText(shared.getItem(STORAGE_KEY)),
    JSON.parse(shared.getItem(LEDGER_HASH_KEY)).hash,
  );

  // Next engine start detects hash mismatch, reconciles, pushes t-plain, and updates ledger hash
  const dev2 = createDevice({ server, storage: shared });
  await dev2.start();
  await dev2.engine.whenIdle();
  assert.ok(
    server.inspect("user-a").tasks.some((t) => t.id === "t-plain" && t.title === "Plain store write" && !t.deleted),
  );
  assert.equal(
    JSON.parse(shared.getItem(LEDGER_HASH_KEY)).hash,
    hashLedgerText(shared.getItem(STORAGE_KEY)),
  );
  dev2.destroy();
});

test("R2-B-02: stale linked tab refuses persistLocalLedger write, enters conflict path, and keeps draft intact", async () => {
  const server = createMemoryServer();
  const sharedStorage = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([
      {
        id: "p1",
        name: "Work",
        todos: [
          {
            id: "t1",
            title: "Initial",
            description: "",
            dueDate: "2026-11-26",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [],
          },
        ],
      },
    ]),
  });

  // Part 1: Engine-level stale tab (missed storage event) refuses write, triggers conflict, releases leadership
  const locks = createFakeLocks();
  const devA = createDevice({ server, storage: sharedStorage, locks });
  await devA.start();
  const devB = createDevice({ server, storage: sharedStorage, locks });
  await devB.start();
  assert.equal(devA.engine.getIsLeader(), true);

  // Tab B makes a valid local edit (disk moves ahead of Tab A without Tab A receiving a storage event)
  devB.store.mutate("Tab B edit", (p) => updateTodo(p[0].todos[0], { title: "Newer from B" }));
  const ledgerAfterB = sharedStorage.getItem(STORAGE_KEY);
  const outboxAfterB = sharedStorage.getItem(OUTBOX_KEY);

  // Stale Tab A tries to write -> MUST refuse, enter conflict, release leadership, and NOT touch disk/outbox!
  assert.throws(
    () => devA.store.mutate("Stale A edit", (p) => updateTodo(p[0].todos[0], { title: "Old stale A" })),
    (err) => err.code === "conflict" && /another tab/i.test(err.message),
  );
  assert.equal(devA.conflictCount, 1);
  assert.equal(devA.engine.getIsLeader(), false);
  assert.equal(devA.store.projects[0].todos[0].title, "Initial");
  assert.equal(sharedStorage.getItem(STORAGE_KEY), ledgerAfterB);
  assert.equal(sharedStorage.getItem(OUTBOX_KEY), outboxAfterB);

  // Tab B takes over leadership and pushes its newer edit cleanly without A clobbering it
  await flushMicrotasks();
  assert.equal(devB.engine.getIsLeader(), true);
  await devB.flushDebounce();
  assert.equal(server.inspect("user-a").tasks.find((t) => t.id === "t1").title, "Newer from B");
  devA.destroy();
  devB.destroy();

  // Part 2: Mounted jsdom tab — stale tab submitting an editor draft enters conflict banner & keeps draft intact
  const locks2 = createFakeLocks();
  const sched1 = createFakeScheduler();
  const sched2 = createFakeScheduler();
  const att = createAttachmentStore({ backend: createMemoryBackend() });
  const tab1 = mountJsdomTab({ storage: sharedStorage, attachments: att, scheduler: sched1, locks: locks2 });
  const tab2 = mountJsdomTab({ storage: sharedStorage, attachments: att, scheduler: sched2, locks: locks2 });
  try {
    await tab1.app.sync.start({ userId: "user-a", remote: server.connect("user-a") });
    await tab2.app.sync.start({ userId: "user-a", remote: server.connect("user-a") });
    await flushMicrotasks();

    // Open editor in Tab 2 and type an unsaved draft
    tab2.activate();
    tab2.$("#tasks .task-title").click();
    assert.equal(tab2.$("#task-dialog").open, true);
    tab2.$("#edit-title").value = "Tab 2 unsaved draft";

    // Detach Tab 2 from peer storage events to simulate a missed/delayed storage event, then Tab 1 edits!
    tab2.storage.detach();
    tab1.activate();
    tab1.app.store.mutate("Tab 1 newer", (p) =>
      updateTodo(p[0].todos[0], { title: "Tab 1 committed" }),
    );
    const diskAfterTab1 = sharedStorage.getItem(STORAGE_KEY);
    const outboxAfterTab1 = sharedStorage.getItem(OUTBOX_KEY);

    // Tab 2 submits its stale form -> refused via conflict path, banner shown, draft kept intact!
    tab2.activate();
    tab2.$("#task-form").dispatchEvent(
      new tab2.dom.window.Event("submit", { bubbles: true, cancelable: true }),
    );
    assert.equal(tab2.$("#task-dialog").open, true);
    assert.equal(tab2.$("#edit-title").value, "Tab 2 unsaved draft");
    assert.match(tab2.$("#task-error").textContent, /another tab/i);
    assert.equal(tab2.$("#storage-warning").hidden, false);
    assert.match(tab2.$("#storage-warning").textContent, /another tab/i);
    assert.ok(tab2.$('#storage-warning button[data-action="reload"]'));
    assert.equal(sharedStorage.getItem(STORAGE_KEY), diskAfterTab1);
    assert.equal(sharedStorage.getItem(OUTBOX_KEY), outboxAfterTab1);
  } finally {
    tab1.destroy();
    tab2.destroy();
  }
});

test("R2-B-05: reconcile revives server-deleted row only when local content differs from tombstone payload", async () => {
  const server = createMemoryServer();
  const shared = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([
      {
        id: "p-main",
        name: "Main",
        todos: [
          {
            id: "t-del-same",
            title: "Same stale title",
            description: "same desc",
            dueDate: "",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [],
          },
          {
            id: "t-del-edit",
            title: "Original before delete",
            description: "",
            dueDate: "",
            priority: "low",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [],
          },
        ],
      },
      { id: "p-del-same", name: "Deleted Same Project", todos: [] },
      { id: "p-del-edit", name: "Deleted Edited Project", todos: [] },
    ]),
  });

  // 1. Device A links and syncs all rows
  const devA = createDevice({ server, storage: shared });
  await devA.start();
  await devA.engine.whenIdle();
  assert.equal(server.inspect("user-a").tasks.length, 2);
  assert.equal(server.inspect("user-a").projects.length, 3);

  // Snapshot the pre-delete ledger (simulating an old copy held by a non-engine writer)
  const preDeleteSnapshot = structuredClone(devA.store.projects);

  // 2. Another device deletes t-del-same, t-del-edit, p-del-same, and p-del-edit on the server
  const devB = createDevice({ server });
  await devB.start();
  await devB.engine.whenIdle();
  devB.store.mutate("Delete rows", (p) => {
    removeTodoFromProject(p.find((x) => x.id === "p-main"), "t-del-same");
    removeTodoFromProject(p.find((x) => x.id === "p-main"), "t-del-edit");
    removeProject(p, "p-del-same");
    removeProject(p, "p-del-edit");
  });
  await devB.flushDebounce();

  // Device A pulls all 4 tombstones so knownProjects / knownTasks hold their exact tombstone payloads
  await devA.syncNow();
  await devA.engine.whenIdle();
  assert.equal(devA.store.projects.length, 1);
  assert.equal(devA.store.projects[0].todos.length, 0);
  devA.destroy();

  // 3. Non-engine writer writes back:
  //    - t-del-same & p-del-same UNCHANGED vs their tombstone payloads (must NOT be revived!)
  //    - t-del-edit & p-del-edit EDITED vs their tombstone payloads (MUST be revived!)
  const staleAndEdited = structuredClone(preDeleteSnapshot);
  staleAndEdited[0].todos.find((t) => t.id === "t-del-edit").title = "Edited after delete";
  staleAndEdited.find((p) => p.id === "p-del-edit").name = "Renamed after delete";
  saveProjects(staleAndEdited, shared);

  // 4. Device A restarts -> hash mismatch triggers reconcileUnqueuedLocalRows
  const devA2 = createDevice({ server, storage: shared });
  await devA2.start();
  await devA2.engine.whenIdle();

  // Unchanged stale copies MUST stay deleted on server and absent locally!
  assert.equal(server.inspect("user-a").tasks.find((t) => t.id === "t-del-same").deleted, true);
  assert.equal(server.inspect("user-a").projects.find((p) => p.id === "p-del-same").deleted, true);
  assert.equal(
    devA2.store.projects.some((p) => p.id === "p-del-same"),
    false,
  );
  assert.equal(
    devA2.store.projects[0].todos.some((t) => t.id === "t-del-same"),
    false,
  );

  // Edited copies MUST be revived live on server and locally!
  const revivedTask = server.inspect("user-a").tasks.find((t) => t.id === "t-del-edit");
  const revivedProj = server.inspect("user-a").projects.find((p) => p.id === "p-del-edit");
  assert.equal(revivedTask.deleted, false);
  assert.equal(revivedTask.title, "Edited after delete");
  assert.equal(revivedProj.deleted, false);
  assert.equal(revivedProj.name, "Renamed after delete");
  assert.ok(devA2.store.projects.some((p) => p.id === "p-del-edit" && p.name === "Renamed after delete"));
  assert.ok(
    devA2.store.projects
      .find((p) => p.id === "p-main")
      .todos.some((t) => t.id === "t-del-edit" && t.title === "Edited after delete"),
  );

  devA2.destroy();
  devB.destroy();

  // Also isolate engine.getProtectedAttachmentIds() Undo-snapshot GC protection directly
  // (kills M1b in src/sync.js even without mountApp's host callback):
  const nowMs = Date.parse("2026-11-28T10:00:00.000Z");
  const oldIso = new Date(nowMs - 3 * DEFAULT_GC_GRACE_MS).toISOString();
  const imgBytes = new Uint8Array([3, 1, 4, 1]);
  const gcAtt = createAttachmentStore({
    backend: createMemoryBackend({
      initial: [
        ["att-engine-undo", new Blob([imgBytes], { type: "image/webp" }), oldIso],
        ["att-engine-orphan", new Blob([new Uint8Array([9])], { type: "image/webp" }), oldIso],
      ],
    }),
  });
  const gcServer = createMemoryServer();
  const gcDev = createDevice({
    server: gcServer,
    attachments: gcAtt,
    initialProjects: [
      {
        id: "p-gc",
        name: "Work",
        todos: [
          {
            id: "t-gc",
            title: "Has old image",
            description: "",
            dueDate: "",
            priority: "medium",
            completed: false,
            createdAt: oldIso,
            attachments: [makeAttachmentMeta("att-engine-undo", imgBytes, { createdAt: oldIso })],
          },
        ],
      },
    ],
  });
  await gcDev.start();
  // Delete task and sync delete BEFORE GC starts (outbox empty, store.projects empty; ONLY undoProjects protects it!)
  gcDev.store.mutate("Delete task", (p) => removeTodoFromProject(p[0], "t-gc"));
  await gcDev.flushDebounce();
  assert.equal(readOutbox(gcDev.storage).outbox.entries.length, 0);
  assert.equal(gcDev.store.undoAvailable, true);

  const gcRes = await garbageCollectAttachments(gcAtt, gcDev.store.projects, {
    now: () => new Date(nowMs),
    getProjects: () => gcDev.store.projects,
    getPreserveIds: () => gcDev.engine.getProtectedAttachmentIds(),
  });
  assert.equal(gcRes.skipped, false);
  assert.deepEqual(gcRes.deleted, ["att-engine-orphan"]);
  assert.ok(await gcAtt.get("att-engine-undo"));
  assert.equal(gcDev.store.undo(), "Delete task");
  assert.equal(gcDev.store.projects[0].todos[0].attachments[0].id, "att-engine-undo");
  gcDev.destroy();
});

test("R2-B-03 (M3c/M3d): account-switch resolveMerge rejects non-switch choices, requires expectedRevision, and returns stale without wiping on changed revision", async () => {
  const server = createMemoryServer();
  const aliceBytes = new Uint8Array([1, 2, 3, 4]);
  const sharedStorage = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([
      {
        id: "p-alice",
        name: "Alice Work",
        todos: [
          {
            id: "t-alice",
            title: "Alice Task",
            description: "",
            dueDate: "",
            priority: "medium",
            completed: false,
            createdAt: "2026-11-26T10:00:00.000Z",
            attachments: [makeAttachmentMeta("att-alice", aliceBytes)],
          },
        ],
      },
    ]),
  });
  const sharedAtt = createAttachmentStore({
    backend: createMemoryBackend({
      initial: [["att-alice", new Blob([aliceBytes], { type: "image/webp" })]],
    }),
  });

  const dev = createDevice({
    server,
    userId: "alice",
    storage: sharedStorage,
    attachments: sharedAtt,
  });
  await dev.start();
  dev.engine.stop();

  // Bob signs in -> account-switch decision pending
  await dev.engine.start({ userId: "bob", remote: server.connect("bob") });
  const req = dev.engine.getPendingMerge();
  assert.equal(req.kind, "account-switch");
  const ledgerBefore = sharedStorage.getItem(STORAGE_KEY);
  const outboxBefore = sharedStorage.getItem(OUTBOX_KEY);

  // Mutant M3c: reject "combine", "use-account", and unknown choices without wiping anything!
  for (const badChoice of ["combine", "use-account", "wipe-now"]) {
    await assert.rejects(
      () => dev.engine.resolveMerge(badChoice, req.revision),
      (err) => err.code === "invalid_data",
    );
    assert.equal(dev.engine.getPendingMerge()?.kind, "account-switch");
    assert.equal(sharedStorage.getItem(STORAGE_KEY), ledgerBefore);
    assert.equal(sharedStorage.getItem(OUTBOX_KEY), outboxBefore);
    assert.ok(await sharedAtt.get("att-alice"));
  }

  // Mutant M3d (part 1): omitting / null / blank expectedRevision MUST reject without wiping!
  for (const missingRev of [undefined, null, "", "   "]) {
    await assert.rejects(
      () => dev.engine.resolveMerge("use-new-account", missingRev),
      (err) => err.code === "invalid_data",
    );
    assert.equal(dev.engine.getPendingMerge()?.kind, "account-switch");
    assert.equal(sharedStorage.getItem(STORAGE_KEY), ledgerBefore);
    assert.equal(sharedStorage.getItem(OUTBOX_KEY), outboxBefore);
    assert.ok(await sharedAtt.get("att-alice"));
  }

  // Mutant M3d (part 2): wrong expectedRevision returns stale and wipes nothing!
  const wrongRevRes = await dev.engine.resolveMerge("use-new-account", "wrong-revision");
  assert.equal(wrongRevRes.applied, false);
  assert.equal(wrongRevRes.stale, true);
  assert.equal(sharedStorage.getItem(STORAGE_KEY), ledgerBefore);
  assert.equal(sharedStorage.getItem(OUTBOX_KEY), outboxBefore);
  assert.ok(await sharedAtt.get("att-alice"));

  // Mutant M3d (part 3): disk data changes after prompt -> old req.revision returns stale, refreshes revision, wipes nothing!
  const changedLedger = structuredClone(dev.store.projects);
  changedLedger[0].todos[0].title = "Alice Added Edit";
  sharedStorage.setItem(STORAGE_KEY, JSON.stringify(changedLedger));

  const changedRevRes = await dev.engine.resolveMerge("use-new-account", req.revision);
  assert.equal(changedRevRes.applied, false);
  assert.equal(changedRevRes.stale, true);
  assert.notEqual(changedRevRes.mergeRequest.revision, req.revision);
  assert.equal(changedRevRes.mergeRequest.unsyncedCount, 1);
  assert.equal(readOutbox(sharedStorage).outbox.owner, "alice");
  assert.ok(await sharedAtt.get("att-alice"));

  // Confirming with the refreshed revision succeeds cleanly
  const okRes = await dev.engine.resolveMerge(
    "use-new-account",
    changedRevRes.mergeRequest.revision,
  );
  assert.equal(okRes.applied, true);
  await dev.engine.whenIdle();
  assert.equal(readOutbox(sharedStorage).outbox.owner, "bob");
  assert.equal(await sharedAtt.get("att-alice"), null);

  dev.destroy();
});

test("R2-B-04: clearPreviousOwnerDeviceData takes write lock, re-checks isDirty and revision inside lock, resets outbox and ledger before deleting blobs", async () => {
  const server = createMemoryServer();
  const aliceBytes = new Uint8Array([5, 6, 7, 8]);
  const makeFixtureStorage = () =>
    createFakeStorage({
      [STORAGE_KEY]: JSON.stringify([
        {
          id: "p-alice",
          name: "Alice",
          todos: [
            {
              id: "t-alice",
              title: "Keep safe",
              description: "",
              dueDate: "",
              priority: "medium",
              completed: false,
              createdAt: "2026-11-26T10:00:00.000Z",
              attachments: [makeAttachmentMeta("att-order", aliceBytes)],
            },
          ],
        },
      ]),
    });

  const sharedStorage = makeFixtureStorage();
  const baseAtt = createAttachmentStore({
    backend: createMemoryBackend({
      initial: [["att-order", new Blob([aliceBytes], { type: "image/webp" })]],
    }),
  });
  const locks = createFakeLocks();

  const events = [];
  let recording = false;
  const origSetItem = sharedStorage.setItem.bind(sharedStorage);
  const origRemoveItem = sharedStorage.removeItem.bind(sharedStorage);
  sharedStorage.setItem = (k, v) => {
    if (recording && k === OUTBOX_KEY) {
      events.push(`outbox:${JSON.parse(v).owner}:lock=${locks.isHeld(WRITE_LOCK_NAME)}`);
    }
    return origSetItem(k, v);
  };
  sharedStorage.removeItem = (k) => {
    if (recording && k === STORAGE_KEY) {
      events.push(`ledger-removed:lock=${locks.isHeld(WRITE_LOCK_NAME)}`);
    }
    return origRemoveItem(k);
  };
  const trackedAtt = {
    ...baseAtt,
    async delete(id) {
      if (recording) {
        events.push(`blob-delete:${id}:lock=${locks.isHeld(WRITE_LOCK_NAME)}`);
      }
      return baseAtt.delete(id);
    },
  };

  let dirty = false;
  const dev = createDevice({
    server,
    userId: "alice",
    storage: sharedStorage,
    attachments: trackedAtt,
    locks,
    isDirty: () => dirty,
  });
  await dev.start();
  dev.engine.stop();

  await dev.engine.start({ userId: "bob", remote: server.connect("bob") });
  const req = dev.engine.getPendingMerge();
  assert.equal(req.kind, "account-switch");

  // 1. Hold WRITE_LOCK_NAME while dirty starts false, flip dirty = true before releasing -> inside-lock isDirty blocks wipe!
  let releaseLock1;
  let lock1Acquired;
  const lock1AcquiredP = new Promise((r) => {
    lock1Acquired = r;
  });
  const lock1P = locks.request(WRITE_LOCK_NAME, { mode: "exclusive" }, async () => {
    lock1Acquired();
    await new Promise((r) => {
      releaseLock1 = r;
    });
  });
  await lock1AcquiredP;

  const dirtyRaceP = dev.engine.resolveMerge("use-new-account", req.revision);
  await flushMicrotasks();
  dirty = true;
  releaseLock1();
  await lock1P;

  const dirtyRaceRes = await dirtyRaceP;
  assert.equal(dirtyRaceRes.applied, false);
  assert.equal(dirtyRaceRes.dirtyDeferred, true);
  assert.equal(readOutbox(sharedStorage).outbox.owner, "alice");
  assert.ok(sharedStorage.getItem(STORAGE_KEY));
  assert.ok(await baseAtt.get("att-order"));
  dirty = false;

  // 2. Hold WRITE_LOCK_NAME, mutate ledger on disk before releasing -> inside-lock revision check blocks wipe!
  let releaseLock2;
  let lock2Acquired;
  const lock2AcquiredP = new Promise((r) => {
    lock2Acquired = r;
  });
  const lock2P = locks.request(WRITE_LOCK_NAME, { mode: "exclusive" }, async () => {
    lock2Acquired();
    await new Promise((r) => {
      releaseLock2 = r;
    });
  });
  await lock2AcquiredP;

  const revRaceP = dev.engine.resolveMerge("use-new-account", req.revision);
  await flushMicrotasks();
  const mutatedDisk = structuredClone(dev.store.projects);
  mutatedDisk[0].todos[0].title = "Edited while lock held";
  origSetItem(STORAGE_KEY, JSON.stringify(mutatedDisk));
  releaseLock2();
  await lock2P;

  const revRaceRes = await revRaceP;
  assert.equal(revRaceRes.applied, false);
  assert.equal(revRaceRes.stale, true);
  assert.equal(readOutbox(sharedStorage).outbox.owner, "alice");
  assert.ok(await baseAtt.get("att-order"));

  // 3. Confirm with updated revision: verify write lock held, outbox & ledger reset BEFORE blob deletion!
  recording = true;
  const finalRes = await dev.engine.resolveMerge(
    "use-new-account",
    revRaceRes.mergeRequest.revision,
  );
  recording = false;
  assert.equal(finalRes.applied, true);
  await dev.engine.whenIdle();

  const outboxResetIdx = events.indexOf("outbox:null:lock=true");
  const ledgerResetIdx = events.indexOf("ledger-removed:lock=true");
  const blobDeleteIdx = events.indexOf("blob-delete:att-order:lock=true");
  assert.ok(outboxResetIdx !== -1, `Expected outbox reset under lock, saw: ${events.join(", ")}`);
  assert.ok(ledgerResetIdx !== -1, `Expected ledger removal under lock, saw: ${events.join(", ")}`);
  assert.ok(blobDeleteIdx !== -1, `Expected blob deletion under lock, saw: ${events.join(", ")}`);
  assert.ok(outboxResetIdx < blobDeleteIdx, "Outbox must reset before blob deletion");
  assert.ok(ledgerResetIdx < blobDeleteIdx, "Ledger must reset before blob deletion");
  assert.equal(await baseAtt.get("att-order"), null);

  dev.destroy();
});

test("F005c text normalization: rowContentsEqual and rowPayloadsEqual treat null and empty string as equal for optional task text fields", () => {
  const withEmpty = {
    id: "t1",
    project_id: "p1",
    title: "Task",
    description: "",
    due_date: "",
    priority: "medium",
    completed: false,
    created_at: "",
    attachments: [],
    position: 0,
    deleted: false,
  };
  const withNulls = {
    ...withEmpty,
    description: null,
    due_date: null,
    created_at: null,
  };
  assert.equal(rowContentsEqual("tasks", withEmpty, withNulls), true);
  assert.equal(rowPayloadsEqual("tasks", withEmpty, withNulls), true);
  assert.equal(
    rowContentsEqual("tasks", withEmpty, { ...withNulls, description: "Has text" }),
    false,
  );
  assert.equal(
    rowContentsEqual("tasks", withEmpty, { ...withNulls, due_date: "2026-11-26" }),
    false,
  );
  assert.equal(
    rowContentsEqual("tasks", withEmpty, { ...withNulls, created_at: "2026-11-26T10:00:00.000Z" }),
    false,
  );
});

test("R3-B-01: empty-account bind does not strand a task another tab adds during the inventory fetch", async () => {
  const server = createMemoryServer();
  const shared = createFakeStorage({
    [STORAGE_KEY]: JSON.stringify([{ id: "p1", name: "Work", todos: [] }]),
  });
  const A = createDevice({ server, storage: shared });
  const remote = server.connect("user-a");
  const origPull = remote.pullSince;
  let injected = false;
  remote.pullSince = async function (...args) {
    if (!injected) {
      injected = true;
      // Tab B (signed out, unlinked, plain save) adds a task while A's inventory is in flight.
      const plain = createStore(readProjects(shared).projects, { save: (p) => saveProjects(p, shared) });
      plain.mutate("B add", (p) => addTodoToProject(p[0], { ...createTodo({ title: "From tab B" }), id: "t-b" }));
    }
    return origPull.apply(this, args);
  };
  await A.start(remote);
  await A.engine.whenIdle();
  await flushMicrotasks();
  await A.flushDebounce();
  A.destroy();
  // Reload: fresh engine on same storage
  const A2 = createDevice({ server, storage: shared });
  await A2.start();
  await A2.engine.whenIdle();
  await flushMicrotasks();
  await A2.scheduler.advanceBy(16 * 60 * 1000);
  await A2.engine.whenIdle();
  await A2.syncNow();
  await A2.engine.whenIdle();
  const onServer = server.inspect("user-a").tasks.some((t) => t.id === "t-b");
  A2.destroy();
  assert.ok(onServer, "t-b never reaches the account");
});

test("R3-B-02: adopt re-checks 'untouched' inside the write lock and falls back to the merge choice", async () => {
  const server = createMemoryServer();
  const pc = createDevice({
    server,
    initialProjects: [{ id: "p1", name: "Account data", todos: [] }],
  });
  await pc.start();
  await pc.engine.whenIdle();
  await pc.syncNow();
  await pc.engine.whenIdle();
  assert.equal(server.inspect("user-a").projects.length, 1, "account has data before the phone signs in");
  pc.destroy();

  // A fresh, never-saved phone. Another tab's first save lands while this tab waits for the write lock.
  const phoneStorage = createFakeStorage({});
  const baseLocks = createFakeLocks();
  let injected = false;
  const locks = {
    ...baseLocks,
    request(name, ...rest) {
      if (name === WRITE_LOCK_NAME && !injected && phone?.engine.getStatus().phase === "syncing") {
        injected = true;
        saveProjects(
          [{ id: "p-tab-b", name: "Other tab", todos: [{ ...createTodo({ title: "From tab B" }), id: "t-b" }] }],
          phoneStorage,
        );
      }
      return baseLocks.request(name, ...rest);
    },
  };
  let phone = null;
  phone = createDevice({ server, storage: phoneStorage, locks });
  await phone.start();
  await phone.engine.whenIdle();
  await phone.scheduler.advanceBy(65 * 1000);
  await phone.engine.whenIdle();
  await flushMicrotasks();

  assert.ok(injected, "the other tab's save was injected during the lock wait");
  const disk = phoneStorage.getItem(STORAGE_KEY);
  assert.ok(disk.includes("t-b"), "the other tab's task is still on disk (adopt did not overwrite it)");
  assert.equal(phone.engine.getPendingMerge()?.kind, "first-signin-merge", "falls back to the merge choice");
  phone.destroy();
});

test("C-O-05: incremental pull 5 s overlap picks up out-of-order commits behind cursor without moving cursor back or causing no-op churn", async () => {
  assert.equal(PULL_OVERLAP_MS, 5000);

  const server = createMemoryServer();
  server.clock.set("2026-11-26T10:00:10.000123Z");

  // Seed shared project on server
  const devA = createDevice({
    server,
    initialProjects: [{ id: "p1", name: "Work", todos: [] }],
  });
  await devA.start();

  const devB = createDevice({ server });
  await devB.start();

  const reader = createDevice({ server });
  await reader.start();
  reader.remote.setSuppressHints(true);

  // 1. Device A begins a push for Row A stamped at T1 (tx start time), paused before commit.
  const gateA = devA.remote.pauseNext("pushRows", { stampAtStart: true });
  devA.store.mutate("Add Row A", (p) =>
    addTodoToProject(p[0], { ...createTodo({ title: "Row A (T1)" }), id: "t-a" }),
  );
  devA.scheduler.advanceBy(1100);
  const startedA = await gateA.started;
  const t1 = startedA.txStartStamp;
  assert.ok(t1, "paused push captured transaction-start timestamp T1");

  // 2. Clock advances 2 s to T2 > T1; Device B pushes Row B (stamped T2) and reader pulls it.
  server.clock.advanceMs(2000);
  devB.store.mutate("Add Row B", (p) =>
    addTodoToProject(p[0], { ...createTodo({ title: "Row B (T2)" }), id: "t-b" }),
  );
  await devB.flushDebounce();

  await reader.syncNow();
  assert.deepEqual(
    reader.store.projects[0].todos.map((t) => t.id),
    ["t-b"],
  );
  const stateAfterB = JSON.parse(reader.storage.getItem(`${STATE_KEY_PREFIX}user-a`));
  const cursorAfterB = stateAfterB.cursors.tasks;
  assert.equal(cursorAfterB.id, "t-b");
  const t2 = cursorAfterB.updated_at;
  assert.equal(compareTimestamps(t1, t2), -1, "Row A stamp T1 is strictly earlier than Row B stamp T2");

  // 3. Row A now commits with its earlier transaction-start stamp T1 (out of commit order).
  gateA.release();
  await devA.engine.whenIdle();
  const serverRowA = server.inspect("user-a").tasks.find((t) => t.id === "t-a");
  assert.equal(serverRowA.updated_at, t1);

  // 4. Incremental pull on reader (NOT full reconciliation) starts at cursor.updated_at - 5 s
  //    using exact microsecond arithmetic and picks up Row A!
  reader.remote.clearTrace();
  await reader.syncNow();
  const taskPulls = reader.remote
    .getTrace()
    .filter((e) => e.method === "pullSince" && e.table === "tasks");
  assert.ok(taskPulls.length >= 1);
  assert.notEqual(taskPulls[0].after, null, "must be an incremental pull, not full reconciliation");
  assert.equal(taskPulls[0].after.id, "");
  assert.deepEqual(
    reader.store.projects[0].todos.map((t) => t.id).sort(),
    ["t-a", "t-b"],
    "incremental pull with 5 s overlap must pick up out-of-order Row A",
  );
  assert.equal(
    taskPulls[0].after.updated_at,
    "2026-11-26T10:00:07.002123Z",
    "incremental pull starts exactly 5 s (preserving microseconds) before cursor.updated_at",
  );

  // 5. Persisted cursor never moves backward (stays at max(old, last-seen) = T2).
  const stateAfterA = JSON.parse(reader.storage.getItem(`${STATE_KEY_PREFIX}user-a`));
  assert.deepEqual(stateAfterA.cursors.tasks, cursorAfterB);

  // Even if an overlap pull returns ONLY a row older than the persisted cursor, cursor stays at T2.
  const origPullSince = reader.remote.pullSince;
  reader.remote.pullSince = async (table, after, limit) => {
    if (table === "tasks") {
      return { rows: [serverRowA], more: false };
    }
    return origPullSince(table, after, limit);
  };
  await reader.syncNow();
  reader.remote.pullSince = origPullSince;
  const stateAfterOlderOnly = JSON.parse(reader.storage.getItem(`${STATE_KEY_PREFIX}user-a`));
  assert.deepEqual(stateAfterOlderOnly.cursors.tasks, cursorAfterB);

  // 6. Re-reading already-known rows is a complete no-op: no apply, no Undo dismiss, no outbox change, no redraw.
  reader.store.mutate("Local edit with Undo", (p) =>
    addTodoToProject(p[0], { ...createTodo({ title: "Keep my Undo" }), id: "t-local" }),
  );
  await reader.flushDebounce();
  assert.equal(reader.store.undoAvailable, true, "pure ack keeps Undo available");

  const appliedBefore = reader.appliedCount;
  const outboxBefore = reader.storage.getItem(OUTBOX_KEY);
  const cursorBeforeNoop = JSON.parse(
    reader.storage.getItem(`${STATE_KEY_PREFIX}user-a`),
  ).cursors.tasks;
  let ledgerWrites = 0;
  let outboxWrites = 0;
  const origSetItem = reader.storage.setItem;
  reader.storage.setItem = (k, v) => {
    if (k === STORAGE_KEY) ledgerWrites += 1;
    if (k === OUTBOX_KEY) outboxWrites += 1;
    return origSetItem(k, v);
  };

  reader.remote.clearTrace();
  await reader.syncNow();
  reader.storage.setItem = origSetItem;

  assert.ok(
    reader.remote.getTrace().some((e) => e.method === "pullSince" && e.table === "tasks"),
    "incremental overlap pull actually ran",
  );
  assert.equal(reader.appliedCount, appliedBefore, "no apply or redraw on re-read");
  assert.equal(reader.store.undoAvailable, true, "Undo not dismissed on re-read");
  assert.equal(ledgerWrites, 0, "todo-projects not rewritten on re-read");
  assert.equal(outboxWrites, 0, "outbox untouched on re-read");
  assert.equal(reader.storage.getItem(OUTBOX_KEY), outboxBefore);
  assert.deepEqual(
    JSON.parse(reader.storage.getItem(`${STATE_KEY_PREFIX}user-a`)).cursors.tasks,
    cursorBeforeNoop,
  );

  devA.destroy();
  devB.destroy();
  reader.destroy();
});

test("R2-C-06: push ack landing while pull is paging does not downgrade known rows to an older re-read in stageIntoState", async () => {
  const server = createMemoryServer();
  server.clock.set("2026-11-26T10:00:00.000000Z");

  const dev = createDevice({
    server,
    initialProjects: [
      {
        id: "p1",
        name: "Project v1",
        todos: [{ ...createTodo({ title: "Task v1" }), id: "t1" }],
      },
    ],
  });
  await dev.start();

  // Capture the older T1 rows from server (what page 1 of a pull sees before the push ack lands)
  const initialServer = server.inspect("user-a");
  const oldProjectRow = structuredClone(initialServer.projects.find((p) => p.id === "p1"));
  const oldTaskRow = structuredClone(initialServer.tasks.find((t) => t.id === "t1"));

  // Prepare newer T2 rows (simulating a push ack committed while pull is paging) and a T3 row on page 2
  server.clock.advanceMs(2000);
  const newProjectRow = server.injectRow("user-a", "projects", {
    id: "p1",
    name: "Project v2 (acked)",
    position: oldProjectRow.position,
    deleted: false,
  });
  const newTaskRow = server.injectRow("user-a", "tasks", {
    id: "t1",
    project_id: "p1",
    title: "Task v2 (acked)",
    description: oldTaskRow.description,
    due_date: oldTaskRow.due_date,
    priority: oldTaskRow.priority,
    completed: oldTaskRow.completed,
    created_at: oldTaskRow.created_at,
    attachments: oldTaskRow.attachments,
    position: oldTaskRow.position,
    deleted: false,
  });
  server.clock.advanceMs(1000);
  const page2TaskRow = server.injectRow("user-a", "tasks", {
    id: "t-page2",
    project_id: "p1",
    title: "Arrived on page 2",
    description: "",
    due_date: "",
    priority: "low",
    completed: false,
    created_at: "2026-11-26T10:00:03.000Z",
    attachments: [],
    position: 1,
    deleted: false,
  });

  assert.equal(compareTimestamps(oldProjectRow.updated_at, newProjectRow.updated_at), -1);
  assert.equal(compareTimestamps(oldTaskRow.updated_at, newTaskRow.updated_at), -1);

  // Intercept pullSince so projects and tasks page 1 return the older T1 re-read, and tasks page 2 pauses
  const origPullSince = dev.remote.pullSince;
  let taskPageCalls = 0;
  let releasePage2;
  let resolvePage2Started;
  const page2Started = new Promise((resolve) => {
    resolvePage2Started = resolve;
  });

  dev.remote.pullSince = async (table, after, limit) => {
    if (table === "projects") {
      return { rows: [structuredClone(oldProjectRow)], more: false };
    }
    if (table === "tasks") {
      taskPageCalls += 1;
      if (taskPageCalls === 1) {
        return { rows: [structuredClone(oldTaskRow)], more: true };
      }
      resolvePage2Started();
      await new Promise((resolve) => {
        releasePage2 = resolve;
      });
      return { rows: [structuredClone(page2TaskRow)], more: false };
    }
    return origPullSince(table, after, limit);
  };

  // Start pull; wait until page 1 (with older T1 snapshots) has been fetched and page 2 is paused
  const pullPromise = dev.syncNow();
  await page2Started;

  // While pull is paging, a push ack for newer T2 project + task lands in durable state (and matching ledger)
  const updatedProjects = structuredClone(dev.store.projects);
  updatedProjects[0].name = "Project v2 (acked)";
  updatedProjects[0].todos[0].title = "Task v2 (acked)";
  const serializedLedger = JSON.stringify(updatedProjects);
  dev.storage.setItem(STORAGE_KEY, serializedLedger);
  dev.storage.setItem(
    LEDGER_HASH_KEY,
    JSON.stringify({ hash: hashLedgerText(serializedLedger), owner: "user-a" }),
  );
  dev.store.refreshExternal(updatedProjects, { dismissUndo: false });

  const stateKey = `${STATE_KEY_PREFIX}user-a`;
  const durableState = JSON.parse(dev.storage.getItem(stateKey));
  durableState.knownProjects = durableState.knownProjects.map((row) =>
    row.id === "p1" ? newProjectRow : row,
  );
  durableState.knownTasks = durableState.knownTasks.map((row) =>
    row.id === "t1" ? newTaskRow : row,
  );
  dev.storage.setItem(stateKey, JSON.stringify(durableState));

  // Release page 2 -> pullAndApply re-merges fetched older T1 rows onto latest durable T2 state via stageIntoState
  releasePage2();
  await pullPromise;
  await dev.engine.whenIdle();
  dev.remote.pullSince = origPullSince;

  // Neither project p1 nor task t1 may be downgraded to the older T1 re-read, and page 2's t-page2 is applied
  assert.equal(dev.store.projects[0].name, "Project v2 (acked)");
  const t1 = dev.store.projects[0].todos.find((t) => t.id === "t1");
  const tPage2 = dev.store.projects[0].todos.find((t) => t.id === "t-page2");
  assert.equal(t1?.title, "Task v2 (acked)");
  assert.equal(tPage2?.title, "Arrived on page 2");

  const finalState = JSON.parse(dev.storage.getItem(stateKey));
  const finalProjectRow = finalState.knownProjects.find((row) => row.id === "p1");
  const finalTaskRow = finalState.knownTasks.find((row) => row.id === "t1");
  assert.equal(finalProjectRow.updated_at, newProjectRow.updated_at);
  assert.equal(finalProjectRow.name, "Project v2 (acked)");
  assert.equal(finalTaskRow.updated_at, newTaskRow.updated_at);
  assert.equal(finalTaskRow.title, "Task v2 (acked)");

  dev.destroy();
});
