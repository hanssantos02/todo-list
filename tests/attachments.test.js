import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_GC_GRACE_MS,
  collectReferencedAttachmentIds,
  createAttachmentStore,
  createIndexedDBBackend,
  createMemoryBackend,
  garbageCollectAttachments,
} from "../src/attachments.js";
import { MAX_IMAGE_INPUT_BYTES, prepareImage } from "../src/images.js";

test("in-memory attachment store supports put, get, delete, keys, entries, and estimate", async () => {
  let clock = new Date("2026-10-24T10:00:00.000Z");
  const backend = createMemoryBackend({ now: () => clock });
  const store = createAttachmentStore({ backend });
  assert.equal(store.available, true);
  assert.equal(await store.checkAvailable(), true);
  assert.equal(await store.get("missing"), null);
  assert.deepEqual(await store.keys(), []);
  assert.deepEqual(await store.entries(), []);

  const blobA = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/webp" });
  const blobB = new Blob([new Uint8Array([5, 6])], { type: "image/jpeg" });
  await store.put("a", blobA);
  clock = new Date("2026-10-24T10:05:00.000Z");
  await store.put("b", blobB);

  assert.deepEqual((await store.keys()).sort(), ["a", "b"]);
  assert.deepEqual(await store.entries(), [
    { id: "a", createdAt: "2026-10-24T10:00:00.000Z" },
    { id: "b", createdAt: "2026-10-24T10:05:00.000Z" },
  ]);
  assert.equal((await store.get("a")).size, 4);
  assert.equal((await store.get("b")).type, "image/jpeg");
  assert.equal((await store.estimate()).usage, 6);

  await store.delete("a");
  assert.equal(await store.get("a"), null);
  assert.deepEqual(await store.keys(), ["b"]);
  assert.deepEqual(await store.entries(), [
    { id: "b", createdAt: "2026-10-24T10:05:00.000Z" },
  ]);
});

test("IndexedDB backend entries() exposes id and createdAt from cursor records", async () => {
  const rows = [
    { id: "idb-1", blob: new Blob(["a"]), createdAt: "2026-10-20T08:00:00.000Z" },
    { id: "idb-2", blob: new Blob(["b"]) },
  ];
  const fakeIndexedDB = {
    open() {
      const req = {};
      queueMicrotask(() => {
        req.result = {
          objectStoreNames: { contains: () => true },
          transaction() {
            return {
              objectStore() {
                return {
                  openCursor() {
                    const cursorReq = {};
                    let idx = 0;
                    const emit = () => {
                      queueMicrotask(() => {
                        if (idx >= rows.length) {
                          cursorReq.result = null;
                          cursorReq.onsuccess?.();
                          return;
                        }
                        const row = rows[idx++];
                        cursorReq.result = {
                          key: row.id,
                          value: row,
                          continue: emit,
                        };
                        cursorReq.onsuccess?.();
                      });
                    };
                    emit();
                    return cursorReq;
                  },
                };
              },
            };
          },
          close() {},
        };
        req.onsuccess?.();
      });
      return req;
    },
  };
  const store = createAttachmentStore({
    backend: createIndexedDBBackend({ indexedDB: fakeIndexedDB }),
  });
  assert.deepEqual(await store.entries(), [
    { id: "idb-1", createdAt: "2026-10-20T08:00:00.000Z" },
    { id: "idb-2", createdAt: null },
  ]);
});

test("unavailable and quota-exceeded backends report errors cleanly", async () => {
  const unavailable = createAttachmentStore({
    backend: createMemoryBackend({ available: false }),
  });
  assert.equal(unavailable.available, false);
  assert.equal(await unavailable.checkAvailable(), false);
  assert.equal(await unavailable.get("x"), null);
  assert.deepEqual(await unavailable.keys(), []);
  assert.deepEqual(await unavailable.entries(), []);
  await assert.rejects(() => unavailable.put("x", new Blob(["hi"])));

  const quota = createAttachmentStore({
    backend: createMemoryBackend({ quotaExceeded: true }),
  });
  await assert.rejects(
    () => quota.put("x", new Blob(["hi"])),
    (err) => err.name === "QuotaExceededError",
  );
});

test("GC enforces 24 h grace period: keeps young unreferenced, deletes old unreferenced, always keeps referenced/preserved/invalid createdAt, skips when blocked", async () => {
  const now = new Date("2026-10-24T10:00:00.000Z");
  const oldIso = new Date(now.getTime() - DEFAULT_GC_GRACE_MS - 60_000).toISOString(); // 24 h + 1 min ago
  const exactBoundaryIso = new Date(now.getTime() - DEFAULT_GC_GRACE_MS).toISOString(); // exactly 24 h ago
  const youngIso = new Date(now.getTime() - 5 * 60_000).toISOString(); // 5 min ago (another tab's unsaved paste)
  const almostOldIso = new Date(now.getTime() - DEFAULT_GC_GRACE_MS + 1_000).toISOString(); // 23 h 59 m 59 s ago
  const futureIso = new Date(now.getTime() + 60_000).toISOString(); // clock skew

  const backend = createMemoryBackend({
    initial: [
      ["keep-ref-old", new Blob(["a"], { type: "image/webp" }), oldIso],
      ["keep-ref-young", new Blob(["b"], { type: "image/webp" }), youngIso],
      ["preserve-old", new Blob(["c"], { type: "image/webp" }), oldIso],
      ["orphan-old", new Blob(["d"], { type: "image/webp" }), oldIso],
      ["orphan-exact-24h", new Blob(["e"], { type: "image/webp" }), exactBoundaryIso],
      ["orphan-young-tab-b", new Blob(["f"], { type: "image/webp" }), youngIso],
      ["orphan-almost-old", new Blob(["g"], { type: "image/webp" }), almostOldIso],
      ["orphan-future", new Blob(["h"], { type: "image/webp" }), futureIso],
      ["orphan-missing-ts", new Blob(["i"], { type: "image/webp" }), null],
      ["orphan-undef-ts", new Blob(["j"], { type: "image/webp" }), undefined],
      ["orphan-empty-ts", new Blob(["k"], { type: "image/webp" }), ""],
      ["orphan-bad-ts", new Blob(["l"], { type: "image/webp" }), "not-a-date"],
      ["orphan-num-str-ts", new Blob(["m"], { type: "image/webp" }), "123"],
    ],
  });
  const store = createAttachmentStore({ backend });
  const projects = [
    {
      id: "p1",
      name: "Stream",
      todos: [
        {
          id: "t1",
          title: "Thumb",
          attachments: [
            { id: "keep-ref-old" },
            { id: "keep-ref-young" },
          ],
        },
      ],
    },
  ];
  assert.deepEqual(
    [...collectReferencedAttachmentIds(projects)].sort(),
    ["keep-ref-old", "keep-ref-young"],
  );

  // Blocked storage must NOT delete anything (even old orphans)
  const blockedResult = await garbageCollectAttachments(store, projects, {
    blocked: true,
    now: () => now,
  });
  assert.equal(blockedResult.skipped, true);
  assert.deepEqual(blockedResult.deleted, []);
  assert.equal((await store.keys()).length, 13);

  // Normal startup GC with default 24 h grace deletes only old orphans (>= 24 h)
  const gcResult = await garbageCollectAttachments(store, projects, {
    blocked: false,
    preserveIds: new Set(["preserve-old"]),
    now: () => now,
  });
  assert.equal(gcResult.skipped, false);
  assert.deepEqual(gcResult.deleted.sort(), ["orphan-exact-24h", "orphan-old"]);
  assert.deepEqual((await store.keys()).sort(), [
    "keep-ref-old",
    "keep-ref-young",
    "orphan-almost-old",
    "orphan-bad-ts",
    "orphan-empty-ts",
    "orphan-future",
    "orphan-missing-ts",
    "orphan-num-str-ts",
    "orphan-undef-ts",
    "orphan-young-tab-b",
    "preserve-old",
  ]);

  // Custom injectable graceMs works for shorter windows too, still keeping referenced and invalid timestamps
  const shortGrace = await garbageCollectAttachments(store, projects, {
    blocked: false,
    preserveIds: new Set(["preserve-old"]),
    now: () => now,
    graceMs: 60_000, // 1 min
  });
  assert.equal(shortGrace.skipped, false);
  assert.deepEqual(shortGrace.deleted.sort(), [
    "orphan-almost-old",
    "orphan-young-tab-b",
  ]);
  assert.ok(await store.get("keep-ref-old"));
  assert.ok(await store.get("keep-ref-young"));
  assert.ok(await store.get("orphan-bad-ts"));
  assert.ok(await store.get("orphan-missing-ts"));
  assert.ok(await store.get("orphan-future"));

  // Unavailable store skips safely
  const offline = createAttachmentStore({
    backend: createMemoryBackend({ available: false }),
  });
  const skipped = await garbageCollectAttachments(offline, projects, {
    now: () => now,
  });
  assert.equal(skipped.skipped, true);
});

test("R1-01 repro: Tab A startup GC never deletes an image Tab B just pasted before saving", async () => {
  let clock = new Date("2026-10-24T10:00:00.000Z");
  const sharedBackend = createMemoryBackend({ now: () => clock });
  const sharedStore = createAttachmentStore({ backend: sharedBackend });
  const projectsBeforeSave = [{ id: "p1", name: "Stream", todos: [{ id: "t1", title: "Live", attachments: [] }] }];

  // Tab B pastes an image in the editor (blob written, task not saved yet)
  await sharedStore.put("tab-b-paste", new Blob(["png-bytes"], { type: "image/webp" }));

  // Tab A opens/reloads 10 minutes later and runs startup GC against saved projects
  clock = new Date("2026-10-24T10:10:00.000Z");
  const gc = await garbageCollectAttachments(sharedStore, projectsBeforeSave, {
    now: () => clock,
  });
  assert.equal(gc.skipped, false);
  assert.deepEqual(gc.deleted, []);
  assert.ok(await sharedStore.get("tab-b-paste"));
});

test("prepareImage rejects non-images, SVG, disguised SVG, and files over 25 MB before decoding", async () => {
  const pdf = new Blob(["%PDF-1.4"], { type: "application/pdf" });
  await assert.rejects(() => prepareImage(pdf), /Only images can be attached/);

  const svg = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], {
    type: "image/svg+xml",
  });
  await assert.rejects(() => prepareImage(svg), /Only images can be attached/);

  const disguisedSvg = new Blob(['<?xml version="1.0"?><svg></svg>'], {
    type: "image/png",
  });
  await assert.rejects(
    () => prepareImage(disguisedSvg),
    /Only images can be attached/,
  );

  const huge = {
    type: "image/png",
    size: MAX_IMAGE_INPUT_BYTES + 1,
    name: "huge.png",
  };
  await assert.rejects(() => prepareImage(huge), /25 MB/);
});
