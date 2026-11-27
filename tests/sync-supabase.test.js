import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createSupabaseRemote, mapSupabaseError } from "../src/sync-supabase.js";
import { SyncError, createSyncEngine, compareKey, compareUtf8 } from "../src/sync.js";
import { createMemoryServer } from "../src/sync-remote-memory.js";
import { createStore } from "../src/store.js";
import { createTodo, updateTodo, toggleComplete } from "../src/todo.js";
import { addTodoToProject, removeTodoFromProject } from "../src/project.js";
import { STORAGE_KEY, readProjects, saveProjects } from "../src/storage.js";
import { createAttachmentStore, createMemoryBackend } from "../src/attachments.js";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

function makeProjectRow(overrides = {}) {
  return {
    user_id: USER_A,
    id: "p1",
    name: "Work",
    position: 0,
    deleted: false,
    ...overrides,
  };
}

function makeTaskRow(overrides = {}) {
  return {
    user_id: USER_A,
    id: "t1",
    project_id: "p1",
    title: "Check audio",
    description: "",
    due_date: "",
    priority: "medium",
    completed: false,
    created_at: "2026-11-26T10:00:00.000Z",
    attachments: [],
    position: 0,
    deleted: false,
    ...overrides,
  };
}

function createFakeSupabaseClient(handlers = {}) {
  const calls = [];
  const channels = [];

  const client = {
    calls,
    channels,
    from(table) {
      return {
        upsert(rows, options) {
          calls.push({ kind: "upsert", table, rows: structuredClone(rows), options });
          return {
            async select() {
              if (handlers.upsert) return handlers.upsert(table, rows, options);
              return {
                data: rows.map((r) => ({
                  ...structuredClone(r),
                  updated_at: "2026-11-26T10:00:00.123456+00:00",
                })),
                error: null,
              };
            },
          };
        },
      };
    },
    async rpc(fnName, params) {
      calls.push({ kind: "rpc", fnName, params: structuredClone(params) });
      if (handlers.rpc) return handlers.rpc(fnName, params);
      return { data: [], error: null };
    },
    storage: {
      from(bucket) {
        const api = {
          async upload(path, blob, options) {
            calls.push({ kind: "storage.upload", bucket, path, blob, options });
            if (handlers.upload) return handlers.upload(bucket, path, blob, options);
            return { data: { path }, error: null };
          },
          async download(path) {
            calls.push({ kind: "storage.download", bucket, path });
            if (handlers.download) return handlers.download(bucket, path);
            return { data: new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" }), error: null };
          },
          async list(prefix, options) {
            calls.push({ kind: "storage.list", bucket, prefix, options });
            if (handlers.list) return handlers.list(bucket, prefix, options);
            return { data: [], error: null };
          },
        };
        if (handlers.omitExists !== true) {
          api.exists = async (path) => {
            calls.push({ kind: "storage.exists", bucket, path });
            if (handlers.exists) return handlers.exists(bucket, path);
            return { data: false, error: { status: 404, code: "NoSuchKey", message: "Not found" } };
          };
        }
        return api;
      },
    },
    channel(name) {
      const rec = {
        name,
        listeners: [],
        statusCb: null,
        subscribed: false,
        removed: false,
        on(type, filter, cb) {
          rec.listeners.push({ type, filter, cb });
          return rec;
        },
        subscribe(cb) {
          rec.subscribed = true;
          rec.statusCb = cb;
          return rec;
        },
      };
      channels.push(rec);
      calls.push({ kind: "channel", name });
      return rec;
    },
    removeChannel(ch) {
      ch.removed = true;
      calls.push({ kind: "removeChannel", name: ch.name });
      return Promise.resolve("ok");
    },
  };
  return client;
}

describe("createSupabaseRemote unit contract", () => {
  test("exposes read-only userId and rejects invalid constructor arguments", () => {
    const client = createFakeSupabaseClient();
    const remote = createSupabaseRemote({ client, userId: USER_A });
    assert.equal(remote.userId, USER_A);
    assert.throws(() => {
      remote.userId = USER_B;
    }, TypeError);

    assert.throws(() => createSupabaseRemote({ client: null, userId: USER_A }), {
      name: "SyncError",
      code: "invalid_data",
    });
    assert.throws(() => createSupabaseRemote({ client, userId: "" }), {
      name: "SyncError",
      code: "invalid_data",
    });
    assert.throws(() => createSupabaseRemote({ client, userId: "bad/id" }), {
      name: "SyncError",
      code: "invalid_data",
    });
  });

  test("pushRows sends onConflict user_id,id without updated_at, canonicalizes microseconds, and rejects mismatches before network", async () => {
    const client = createFakeSupabaseClient({
      upsert: async (_table, rows) => ({
        data: rows.map((r) => ({
          ...r,
          updated_at: "2026-11-26 12:00:00.000123+02:00",
        })),
        error: null,
      }),
    });
    const remote = createSupabaseRemote({ client, userId: USER_A });

    // Mismatched user_id rejected BEFORE any network call
    await assert.rejects(
      () => remote.pushRows("projects", [makeProjectRow({ user_id: USER_B })]),
      { name: "SyncError", code: "invalid_data" },
    );
    assert.equal(client.calls.length, 0);

    // Strip updated_at even if caller accidentally included it
    const res = await remote.pushRows("projects", [
      makeProjectRow({ updated_at: "1999-01-01T00:00:00.000000Z" }),
    ]);
    assert.equal(client.calls.length, 1);
    assert.equal(client.calls[0].kind, "upsert");
    assert.equal(client.calls[0].table, "projects");
    assert.deepEqual(client.calls[0].options, { onConflict: "user_id,id" });
    assert.equal(Object.hasOwn(client.calls[0].rows[0], "updated_at"), false);
    assert.equal(res.length, 1);
    assert.equal(res[0].updated_at, "2026-11-26T10:00:00.000123Z");
  });

  test("pushRows throws transient when reply misses an ID, duplicates an ID, or returns an unexpected ID", async () => {
    // Missing one submitted ID
    let client = createFakeSupabaseClient({
      upsert: async (_table, rows) => ({
        data: [{ ...rows[0], updated_at: "2026-11-26T10:00:00.000001Z" }],
        error: null,
      }),
    });
    let remote = createSupabaseRemote({ client, userId: USER_A });
    await assert.rejects(
      () =>
        remote.pushRows("projects", [
          makeProjectRow({ id: "p1" }),
          makeProjectRow({ id: "p2", name: "Home", position: 1 }),
        ]),
      { name: "SyncError", code: "transient" },
    );

    // Duplicate ID in reply (same length, one missing)
    client = createFakeSupabaseClient({
      upsert: async (_table, rows) => ({
        data: [
          { ...rows[0], updated_at: "2026-11-26T10:00:00.000001Z" },
          { ...rows[0], updated_at: "2026-11-26T10:00:00.000002Z" },
        ],
        error: null,
      }),
    });
    remote = createSupabaseRemote({ client, userId: USER_A });
    await assert.rejects(
      () =>
        remote.pushRows("projects", [
          makeProjectRow({ id: "p1" }),
          makeProjectRow({ id: "p2", name: "Home", position: 1 }),
        ]),
      { name: "SyncError", code: "transient" },
    );

    // Extra unexpected ID in reply
    client = createFakeSupabaseClient({
      upsert: async (_table, rows) => ({
        data: [
          { ...rows[0], updated_at: "2026-11-26T10:00:00.000001Z" },
          { ...makeProjectRow({ id: "p-extra" }), updated_at: "2026-11-26T10:00:00.000002Z" },
        ],
        error: null,
      }),
    });
    remote = createSupabaseRemote({ client, userId: USER_A });
    await assert.rejects(
      () => remote.pushRows("projects", [makeProjectRow({ id: "p1" })]),
      { name: "SyncError", code: "transient" },
    );
  });

  test("pullSince calls ledger_pull_<table> with limit+1, sets more, canonicalizes microseconds, and validates rows", async () => {
    const rowsFromRpc = [
      { ...makeTaskRow({ id: "a-b" }), updated_at: "2026-11-26T10:00:00.000001+00:00" },
      { ...makeTaskRow({ id: "aB" }), updated_at: "2026-11-26T10:00:00.000001+00:00" },
      { ...makeTaskRow({ id: "a_b" }), updated_at: "2026-11-26T10:00:00.000002+00:00" },
    ];
    const client = createFakeSupabaseClient({
      rpc: async () => ({ data: rowsFromRpc, error: null }),
    });
    const remote = createSupabaseRemote({ client, userId: USER_A });

    const page1 = await remote.pullSince("tasks", null, 2);
    assert.equal(client.calls[0].kind, "rpc");
    assert.equal(client.calls[0].fnName, "ledger_pull_tasks");
    assert.deepEqual(client.calls[0].params, { after_ts: null, after_id: "", lim: 3 });
    assert.equal(page1.more, true);
    assert.equal(page1.rows.length, 2);
    assert.deepEqual(
      page1.rows.map((r) => r.id),
      ["a-b", "aB"],
    );
    assert.equal(page1.rows[0].updated_at, "2026-11-26T10:00:00.000001Z");

    // Passing after cursor forwards exact updated_at and id
    const exactPage = createFakeSupabaseClient({
      rpc: async () => ({
        data: [
          { ...makeProjectRow({ id: "p1" }), updated_at: "2026-11-26T10:00:00.500000+00:00" },
        ],
        error: null,
      }),
    });
    const r2 = createSupabaseRemote({ client: exactPage, userId: USER_A });
    const res2 = await r2.pullSince(
      "projects",
      { updated_at: "2026-11-26T10:00:00.000001Z", id: "p0" },
      1,
    );
    assert.deepEqual(exactPage.calls[0].params, {
      after_ts: "2026-11-26T10:00:00.000001Z",
      after_id: "p0",
      lim: 2,
    });
    assert.equal(res2.more, false);
    assert.equal(res2.rows.length, 1);

    // Foreign user_id in pull response is rejected with access_denied
    const foreignClient = createFakeSupabaseClient({
      rpc: async () => ({
        data: [
          {
            ...makeProjectRow({ user_id: USER_B }),
            updated_at: "2026-11-26T10:00:00.000001Z",
          },
        ],
        error: null,
      }),
    });
    await assert.rejects(
      () => createSupabaseRemote({ client: foreignClient, userId: USER_A }).pullSince("projects", null, 10),
      { name: "SyncError", code: "access_denied" },
    );
  });

  test("C-O-09: pullSince caps limit at 999 so lim = limit + 1 <= 1000 matches SQL clamp", async () => {
    const makeRows = (count) =>
      Array.from({ length: count }, (_, i) => ({
        ...makeProjectRow({ id: `p-${String(i).padStart(4, "0")}`, position: i }),
        updated_at: "2026-11-26T10:00:00.000001+00:00",
      }));

    // 1000 rows returned when requesting limit = 1000 -> lim capped at 1000, returns 999 rows with more: true
    const clientFull = createFakeSupabaseClient({
      rpc: async (_fn, params) => ({ data: makeRows(params.lim), error: null }),
    });
    const remoteFull = createSupabaseRemote({ client: clientFull, userId: USER_A });
    const res1000 = await remoteFull.pullSince("projects", null, 1000);
    assert.equal(clientFull.calls[0].params.lim, 1000);
    assert.equal(res1000.rows.length, 999);
    assert.equal(res1000.more, true);

    // Larger limit (5000) is also capped at 999 -> lim = 1000
    const res5000 = await remoteFull.pullSince("projects", null, 5000);
    assert.equal(clientFull.calls[1].params.lim, 1000);
    assert.equal(res5000.rows.length, 999);
    assert.equal(res5000.more, true);

    // Exactly 999 rows returned -> more: false
    const clientExact = createFakeSupabaseClient({
      rpc: async () => ({ data: makeRows(999), error: null }),
    });
    const resExact = await createSupabaseRemote({ client: clientExact, userId: USER_A }).pullSince(
      "projects",
      null,
      1000,
    );
    assert.equal(clientExact.calls[0].params.lim, 1000);
    assert.equal(resExact.rows.length, 999);
    assert.equal(resExact.more, false);
  });

  test("blob path encoding, / rejection, exists + list fallback, upload conflict as success, download 404 -> null", async () => {
    const specialId = "att id?with#chars%1";
    const expectedPath = `${USER_A}/${encodeURIComponent(specialId)}`;
    const blob = new Blob([new Uint8Array([9, 8, 7])], { type: "image/webp" });

    const client = createFakeSupabaseClient({
      exists: async () => ({ data: true, error: null }),
      upload: async () => ({
        data: null,
        error: { status: 409, statusCode: "409", message: "The resource already exists" },
      }),
      download: async () => ({
        data: null,
        error: { status: 404, statusCode: "404", code: "NoSuchKey", message: "Object not found" },
      }),
    });
    const remote = createSupabaseRemote({ client, userId: USER_A });

    // Rejects '/' BEFORE any network call
    for (const fn of [
      () => remote.hasBlob("a/b"),
      () => remote.uploadBlob("../secret", blob),
      () => remote.downloadBlob("folder/file.webp"),
    ]) {
      await assert.rejects(fn, { name: "SyncError", code: "invalid_data" });
    }
    assert.equal(client.calls.length, 0);

    // hasBlob encodes path and calls storage.exists
    assert.equal(await remote.hasBlob(specialId), true);
    assert.equal(client.calls[0].kind, "storage.exists");
    assert.equal(client.calls[0].bucket, "attachments");
    assert.equal(client.calls[0].path, expectedPath);

    // uploadBlob passes upsert:false & contentType, treats 409 conflict as success
    await remote.uploadBlob(specialId, blob);
    assert.equal(client.calls[1].kind, "storage.upload");
    assert.equal(client.calls[1].path, expectedPath);
    assert.deepEqual(client.calls[1].options, { upsert: false, contentType: "image/webp" });

    // downloadBlob returns null on 404
    assert.equal(await remote.downloadBlob(specialId), null);
    assert.equal(client.calls[2].kind, "storage.download");
    assert.equal(client.calls[2].path, expectedPath);

    // hasBlob handles thrown non-404 error from exists() (real storage-js throws on 401/500/network)
    const throwingClient = createFakeSupabaseClient({
      exists: async () => {
        const err = new Error("InvalidJWT");
        err.status = 401;
        err.code = "InvalidJWT";
        throw err;
      },
    });
    await assert.rejects(
      () => createSupabaseRemote({ client: throwingClient, userId: USER_A }).hasBlob("abc-123"),
      { name: "SyncError", code: "access_denied" },
    );

    // hasBlob list fallback uses exact name match when exists() is absent
    const listOnlyClient = createFakeSupabaseClient({
      omitExists: true,
      list: async () => ({
        data: [{ name: "abc-123-other" }, { name: "abc-123" }],
        error: null,
      }),
    });
    const listRemote = createSupabaseRemote({ client: listOnlyClient, userId: USER_A });
    assert.equal(await listRemote.hasBlob("abc-123"), true);
    assert.equal(await listRemote.hasBlob("abc"), false);
    assert.equal(listOnlyClient.calls[0].kind, "storage.list");
    assert.equal(listOnlyClient.calls[0].prefix, USER_A);
    assert.deepEqual(listOnlyClient.calls[0].options, { search: "abc-123", limit: 100 });
  });

  test("subscribe binds one unique-topic channel per call with two postgres_changes filters, calls wake once on error/close, and removes channel on unsubscribe", () => {
    const client = createFakeSupabaseClient();
    const remote = createSupabaseRemote({ client, userId: USER_A });

    let wakes = 0;
    const unsub = remote.subscribe(() => {
      wakes += 1;
    });

    assert.equal(client.channels.length, 1);
    const ch = client.channels[0];
    assert.match(ch.name, new RegExp(`^ledger-${USER_A}-\\d+$`));
    assert.equal(ch.subscribed, true);
    assert.equal(ch.listeners.length, 2);
    assert.deepEqual(ch.listeners[0].type, "postgres_changes");
    assert.deepEqual(ch.listeners[0].filter, {
      event: "*",
      schema: "public",
      table: "projects",
      filter: `user_id=eq.${USER_A}`,
    });
    assert.deepEqual(ch.listeners[1].type, "postgres_changes");
    assert.deepEqual(ch.listeners[1].filter, {
      event: "*",
      schema: "public",
      table: "tasks",
      filter: `user_id=eq.${USER_A}`,
    });

    // Events on either table wake without applying payloads
    ch.listeners[0].cb({ new: { id: "p-ignored" } });
    ch.listeners[1].cb({ new: { id: "t-ignored" } });
    assert.equal(wakes, 2);

    // Channel error / close wakes once until resubscribed
    ch.statusCb("CHANNEL_ERROR");
    ch.statusCb("CLOSED");
    assert.equal(wakes, 3);
    ch.statusCb("SUBSCRIBED");
    ch.statusCb("TIMED_OUT");
    assert.equal(wakes, 4);

    // Unsubscribe removes channel and prevents subsequent CLOSED or event wakes
    unsub();
    assert.equal(ch.removed, true);
    assert.ok(client.calls.some((c) => c.kind === "removeChannel" && c.name === ch.name));
    ch.statusCb("CLOSED");
    ch.listeners[0].cb({});
    assert.equal(wakes, 4);

    // C-O-06: a second subscribe call gets a distinct unique Realtime topic
    const unsub2 = remote.subscribe(() => {});
    assert.equal(client.channels.length, 2);
    const ch2 = client.channels[1];
    assert.match(ch2.name, new RegExp(`^ledger-${USER_A}-\\d+$`));
    assert.notEqual(ch2.name, ch.name);
    unsub2();
    assert.ok(client.calls.some((c) => c.kind === "removeChannel" && c.name === ch2.name));
  });

  test("error mapping covers every row of the specification and never leaks row text or keys", async () => {
    const secretKey = "sb_publishable_SECRET_SENTINEL_XYZ";
    const secretTitle = "PRIVATE_TASK_TITLE_DO_NOT_LEAK";

    const cases = [
      ["navigator offline", { message: `something ${secretKey}` }, { isOnline: () => false }, "offline"],
      ["fetch TypeError", new TypeError(`Failed to fetch ${secretKey}`), {}, "offline"],
      [
        "wrapped fetch TypeError (StorageUnknownError)",
        { message: `wrapper ${secretTitle}`, originalError: new TypeError("Failed to fetch") },
        {},
        "offline",
      ],
      ["HTTP 500", { status: 500, message: `internal ${secretTitle}` }, {}, "transient"],
      ["HTTP 503", { status: 503, message: "Service Unavailable" }, {}, "transient"],
      ["HTTP 408", { status: 408, message: "Request Timeout" }, {}, "transient"],
      ["HTTP 429", { status: 429, message: "Too Many Requests" }, {}, "transient"],
      ["AbortError timeout", Object.assign(new Error("timed out"), { name: "TimeoutError" }), {}, "transient"],
      ["HTTP 401", { status: 401, message: `bad ${secretKey}` }, {}, "access_denied"],
      ["HTTP 403", { status: 403, message: "Forbidden" }, {}, "access_denied"],
      ["PG 42501", { code: "42501", message: `new row violates row-level security ${secretTitle}` }, {}, "access_denied"],
      ["JWT error", { code: "PGRST301", message: "JWT expired" }, {}, "access_denied"],
      ["HTTP 400", { status: 400, message: `bad input ${secretTitle}` }, {}, "invalid_data"],
      ["HTTP 409", { status: 409, message: `conflict ${secretTitle}` }, {}, "invalid_data"],
      ["PG 22xxx", { code: "22P02", message: `invalid input syntax for ${secretTitle}` }, {}, "invalid_data"],
      ["PG 23xxx", { code: "23505", message: `Key (title)=(${secretTitle}) already exists` }, {}, "invalid_data"],
      ["Storage 413", { status: 413, statusCode: "413", message: "Payload too large" }, {}, "quota"],
      ["Storage quota message", { status: 400, message: "Bucket size quota exceeded" }, {}, "quota"],
      ["Unknown error", { message: `weird error ${secretKey} ${secretTitle}` }, {}, "transient"],
    ];

    for (const [label, rawErr, opts, expectedCode] of cases) {
      const mapped = mapSupabaseError(rawErr, opts);
      assert.equal(mapped instanceof SyncError, true, `${label}: expected SyncError`);
      assert.equal(mapped.code, expectedCode, `${label}: expected ${expectedCode}, got ${mapped.code}`);
      assert.equal(mapped.message.includes(secretKey), false, `${label}: leaked key`);
      assert.equal(mapped.message.includes(secretTitle), false, `${label}: leaked row text`);
    }

    // C-O-10: PGRST202, 42883, and PGRST204 map to invalid_data with incomplete-setup copy
    for (const rawErr of [
      { status: 404, code: "PGRST202", message: `Could not find function ledger_pull_projects ${secretKey}` },
      { status: 404, code: "42883", message: `function public.ledger_pull_tasks does not exist ${secretTitle}` },
      { status: 400, code: "42883", message: "undefined function" },
      { status: 400, code: "PGRST204", message: `Could not find column in schema cache ${secretTitle}` },
    ]) {
      const mapped = mapSupabaseError(rawErr);
      assert.equal(mapped instanceof SyncError, true);
      assert.equal(mapped.code, "invalid_data");
      assert.equal(mapped.message, "Sync server setup is incomplete.");
      assert.equal(mapped.message.includes(secretKey), false);
      assert.equal(mapped.message.includes(secretTitle), false);
    }
  });

  test('text fidelity passes "" and null through without coercion either way', async () => {
    const client = createFakeSupabaseClient({
      upsert: async (_table, rows) => ({
        data: rows.map((r) => ({
          ...structuredClone(r),
          updated_at: "2026-11-26T10:00:00.000001Z",
        })),
        error: null,
      }),
    });
    const remote = createSupabaseRemote({ client, userId: USER_A });

    const pushed = await remote.pushRows("tasks", [
      makeTaskRow({ id: "t-empty", description: "", due_date: "", created_at: "" }),
      makeTaskRow({ id: "t-null", description: null, due_date: null, created_at: null }),
    ]);

    // Outgoing payload preserved "" vs null verbatim
    assert.strictEqual(client.calls[0].rows[0].description, "");
    assert.strictEqual(client.calls[0].rows[0].due_date, "");
    assert.strictEqual(client.calls[0].rows[0].created_at, "");
    assert.strictEqual(client.calls[0].rows[1].description, null);
    assert.strictEqual(client.calls[0].rows[1].due_date, null);
    assert.strictEqual(client.calls[0].rows[1].created_at, null);

    // Returned rows preserved "" vs null verbatim
    assert.strictEqual(pushed[0].description, "");
    assert.strictEqual(pushed[1].description, null);

    // pullSince preserves "" as "" and does NOT coerce null to "" (so validateRemoteRow rejects null)
    const pullEmptyClient = createFakeSupabaseClient({
      rpc: async () => ({
        data: [
          {
            ...makeTaskRow({ id: "t-empty", description: "", due_date: "", created_at: "" }),
            updated_at: "2026-11-26T10:00:00.000001Z",
          },
        ],
        error: null,
      }),
    });
    const pulled = await createSupabaseRemote({ client: pullEmptyClient, userId: USER_A }).pullSince(
      "tasks",
      null,
      10,
    );
    assert.strictEqual(pulled.rows[0].description, "");
    assert.strictEqual(pulled.rows[0].due_date, "");
    assert.strictEqual(pulled.rows[0].created_at, "");

    const pullNullClient = createFakeSupabaseClient({
      rpc: async () => ({
        data: [
          {
            ...makeTaskRow({ id: "t-null", description: null }),
            updated_at: "2026-11-26T10:00:00.000001Z",
          },
        ],
        error: null,
      }),
    });
    await assert.rejects(
      () =>
        createSupabaseRemote({ client: pullNullClient, userId: USER_A }).pullSince(
          "tasks",
          null,
          10,
        ),
      { name: "SyncError", code: "invalid_data" },
    );
  });
});

// ============================================================================
// Contract parity: F005b scenarios 1, 4, and 12 through createSupabaseRemote
// backed by createMemoryServer (proving adapter matches memoryRemote contract).
// ============================================================================

function createMemoryBackedSupabaseClient(server, userId) {
  const memRemote = server.connect(userId);
  const channelUnsubs = new Map();

  const client = {
    _memRemote: memRemote,
    from(table) {
      return {
        upsert(rows, _options) {
          return {
            async select() {
              try {
                const data = await memRemote.pushRows(table, rows);
                return { data, error: null };
              } catch (err) {
                return { data: null, error: translateMemoryError(err) };
              }
            },
          };
        },
      };
    },
    async rpc(fnName, { after_ts, after_id, lim }) {
      const table = fnName === "ledger_pull_projects" ? "projects" : "tasks";
      const after = after_ts ? { updated_at: after_ts, id: after_id ?? "" } : null;
      const clampedLim = Math.min(Math.max(Number(lim) || 100, 1), 1000);
      try {
        const res = await memRemote.pullSince(table, after, clampedLim);
        return { data: res.rows, error: null };
      } catch (err) {
        return { data: null, error: translateMemoryError(err) };
      }
    },
    storage: {
      from(_bucket) {
        const decodeId = (path) => {
          const idx = path.indexOf("/");
          return decodeURIComponent(path.slice(idx + 1));
        };
        return {
          async exists(path) {
            try {
              const ok = await memRemote.hasBlob(decodeId(path));
              return ok
                ? { data: true, error: null }
                : { data: false, error: { status: 404, code: "NoSuchKey", message: "Not found" } };
            } catch (err) {
              throw translateMemoryError(err);
            }
          },
          async upload(path, blob) {
            try {
              await memRemote.uploadBlob(decodeId(path), blob);
              return { data: { path }, error: null };
            } catch (err) {
              return { data: null, error: translateMemoryError(err) };
            }
          },
          async download(path) {
            try {
              const data = await memRemote.downloadBlob(decodeId(path));
              if (!data) {
                return {
                  data: null,
                  error: { status: 404, code: "NoSuchKey", message: "Object not found" },
                };
              }
              return { data, error: null };
            } catch (err) {
              return { data: null, error: translateMemoryError(err) };
            }
          },
        };
      },
    },
    channel(name) {
      const callbacks = [];
      const ch = {
        name,
        on(_type, _filter, cb) {
          callbacks.push(cb);
          return ch;
        },
        subscribe(statusCb) {
          const unsub = memRemote.subscribe(() => {
            if (callbacks[0]) callbacks[0]({});
          });
          channelUnsubs.set(ch, unsub);
          statusCb?.("SUBSCRIBED");
          return ch;
        },
      };
      return ch;
    },
    removeChannel(ch) {
      const unsub = channelUnsubs.get(ch);
      if (unsub) {
        unsub();
        channelUnsubs.delete(ch);
      }
      return Promise.resolve("ok");
    },
  };
  return client;
}

function translateMemoryError(err) {
  if (err?.code === "offline") return new TypeError("Failed to fetch");
  if (err?.code === "access_denied") return { status: 403, code: "42501", message: "Forbidden" };
  if (err?.code === "invalid_data") return { status: 400, code: "22P02", message: "Bad request" };
  if (err?.code === "quota") return { status: 413, statusCode: "413", message: "Payload too large" };
  return { status: 503, message: "Temporarily unavailable" };
}

function createFakeScheduler(startMs = Date.parse("2026-11-26T10:00:00.000Z")) {
  let currentMs = startMs;
  let online = true;
  let nextId = 1;
  const timers = new Map();
  const listeners = new Map();
  const flush = async () => {
    for (let i = 0; i < 16; i++) await Promise.resolve();
  };
  const sched = {
    now: () => currentMs,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { runAt: currentMs + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    isOnline: () => online,
    isVisible: () => true,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    setOnline(val) {
      const next = Boolean(val);
      const changed = next !== online;
      online = next;
      if (changed) {
        for (const fn of [...(listeners.get(online ? "online" : "offline") || [])]) fn();
      }
    },
    async advanceBy(ms) {
      const target = currentMs + ms;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, e] of timers.entries()) {
          if (e.runAt <= target && (!earliest || e.runAt < earliest.runAt)) {
            earliest = e;
            earliestId = id;
          }
        }
        if (!earliest) break;
        timers.delete(earliestId);
        currentMs = earliest.runAt;
        earliest.fn();
        await flush();
      }
      currentMs = target;
      await flush();
    },
  };
  return sched;
}

function createFakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function createParityDevice({ server, userId = USER_A, initialProjects = null, pageSize = 100 } = {}) {
  const storage = createFakeStorage(
    initialProjects ? { [STORAGE_KEY]: JSON.stringify(initialProjects) } : {},
  );
  const scheduler = createFakeScheduler();
  const attachments = createAttachmentStore({ backend: createMemoryBackend() });
  const sbClient = createMemoryBackedSupabaseClient(server, userId);
  const remote = createSupabaseRemote({
    client: sbClient,
    userId,
    isOnline: () => scheduler.isOnline(),
  });
  let engine = null;
  const initial = readProjects(storage);
  const store = createStore(initial.projects, {
    blocked: initial.blocked,
    save: (projects, meta) => {
      if (engine) {
        return meta?.origin === "sync"
          ? engine.persistSyncLedger(projects)
          : engine.persistLocalLedger(projects, meta);
      }
      return saveProjects(projects, storage);
    },
  });
  engine = createSyncEngine({
    storage,
    store,
    attachments,
    scheduler,
    locks: null,
    pageSize,
  });
  return {
    store,
    engine,
    scheduler,
    attachments,
    sbClient,
    memRemote: sbClient._memRemote,
    remote,
    async start() {
      await engine.start({ userId, remote });
      await engine.whenIdle();
    },
    async flushDebounce() {
      await scheduler.advanceBy(1100);
      await engine.whenIdle();
    },
    async syncNow() {
      await engine.syncNow();
      await engine.whenIdle();
    },
    destroy() {
      engine.destroy();
    },
  };
}

describe("F005b engine parity through createSupabaseRemote", () => {
  test("Parity Scenario 1: PC captures task with image, phone completes & downloads image on demand", async () => {
    const server = createMemoryServer();
    const pc = createParityDevice({
      server,
      initialProjects: [{ id: "p1", name: "Stream", todos: [] }],
    });
    const imgBytes = new Uint8Array([1, 2, 3, 4, 5]);
    await pc.attachments.put("img-parity-1", new Blob([imgBytes], { type: "image/webp" }));
    await pc.start();

    const phone = createParityDevice({ server });
    await phone.start();
    assert.equal(phone.store.projects[0].id, "p1");

    const todo = {
      ...createTodo({ title: "Check camera", dueDate: "2026-11-27" }),
      attachments: [
        {
          id: "img-parity-1",
          type: "image/webp",
          width: 400,
          height: 300,
          size: imgBytes.length,
          name: "cam.webp",
          createdAt: "2026-11-27T01:00:00.000Z",
        },
      ],
    };
    const originalCreatedAt = todo.createdAt;
    pc.store.mutate("Task added", (p) => addTodoToProject(p[0], todo));
    await pc.flushDebounce();
    await phone.syncNow();

    assert.equal(phone.store.projects[0].todos.length, 1);
    assert.equal(phone.store.projects[0].todos[0].id, todo.id);

    // Lazy image download through supabase adapter
    const downloaded = await phone.engine.ensureAttachment("img-parity-1");
    assert.ok(downloaded);
    assert.deepEqual([...new Uint8Array(await downloaded.arrayBuffer())], [...imgBytes]);

    // Phone completes task -> PC converges with original id & createdAt
    phone.store.mutate("Task completed", (p) => toggleComplete(p[0].todos[0]));
    await phone.flushDebounce();
    await pc.syncNow();

    assert.equal(pc.store.projects[0].todos[0].completed, true);
    assert.equal(pc.store.projects[0].todos[0].id, todo.id);
    assert.equal(pc.store.projects[0].todos[0].createdAt, originalCreatedAt);

    pc.destroy();
    phone.destroy();
  });

  test("Parity Scenario 4: phone deletes while PC edits offline — both push orders follow server order", async () => {
    // Order A: phone deletes first, PC edits second -> resurrection
    {
      const server = createMemoryServer();
      const pc = createParityDevice({
        server,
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
      const phone = createParityDevice({ server });
      await phone.start();

      pc.scheduler.setOnline(false);
      pc.memRemote.disconnect();
      pc.store.mutate("Edit", (p) => updateTodo(p[0].todos[0], { title: "Resurrected" }));

      phone.store.mutate("Delete", (p) => removeTodoFromProject(p[0], "t1"));
      await phone.flushDebounce();

      pc.memRemote.reconnect();
      pc.scheduler.setOnline(true);
      await pc.scheduler.advanceBy(100);
      await pc.engine.whenIdle();
      await phone.syncNow();

      assert.equal(pc.store.projects[0].todos.length, 1);
      assert.equal(pc.store.projects[0].todos[0].title, "Resurrected");
      assert.equal(phone.store.projects[0].todos.length, 1);
      assert.equal(phone.store.projects[0].todos[0].title, "Resurrected");
      pc.destroy();
      phone.destroy();
    }

    // Order B: PC edits first, phone deletes second -> removal
    {
      const server = createMemoryServer();
      const pc = createParityDevice({
        server,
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
      const phone = createParityDevice({ server });
      await phone.start();

      phone.scheduler.setOnline(false);
      phone.memRemote.disconnect();
      phone.store.mutate("Delete", (p) => removeTodoFromProject(p[0], "t1"));

      pc.store.mutate("Edit", (p) => updateTodo(p[0].todos[0], { title: "Before delete" }));
      await pc.flushDebounce();

      phone.memRemote.reconnect();
      phone.scheduler.setOnline(true);
      await phone.scheduler.advanceBy(100);
      await phone.engine.whenIdle();
      await pc.syncNow();

      assert.equal(pc.store.projects[0].todos.length, 0);
      assert.equal(phone.store.projects[0].todos.length, 0);
      pc.destroy();
      phone.destroy();
    }
  });

  test("Parity Scenario 12: timestamp ties and microsecond diffs with pageSize 1 and smaller-ID injection", async () => {
    const server = createMemoryServer();
    const tieTs = "2026-11-26T10:00:00.000001Z";
    const nextUsTs = "2026-11-26T10:00:00.000002Z";

    server.injectRow(
      USER_A,
      "projects",
      { id: "p1", name: "Stream", position: 0, deleted: false },
      tieTs,
    );
    for (const [idx, id] of ["ab", "a_b", "aB", "a-b"].entries()) {
      server.injectRow(
        USER_A,
        "tasks",
        {
          id,
          project_id: "p1",
          title: `Task ${id}`,
          description: "",
          due_date: "",
          priority: "medium",
          completed: false,
          created_at: "2026-11-26T10:00:00.000Z",
          attachments: [],
          position: idx,
          deleted: false,
        },
        id === "ab" ? nextUsTs : tieTs,
      );
    }

    const dev = createParityDevice({ server, pageSize: 1 });
    await dev.start();
    assert.deepEqual(
      dev.store.projects[0].todos.map((t) => t.id).sort(compareUtf8),
      ["a-b", "aB", "a_b", "ab"],
    );

    // Inject a smaller ID at the exact boundary timestamp after first pass -> inclusive boundary replay picks it up!
    server.injectRow(
      USER_A,
      "tasks",
      {
        id: "00-late-same-ts",
        project_id: "p1",
        title: "Late same timestamp",
        description: "",
        due_date: "",
        priority: "high",
        completed: false,
        created_at: "2026-11-26T10:00:00.000Z",
        attachments: [],
        position: 4,
        deleted: false,
      },
      nextUsTs,
    );

    await dev.syncNow();
    const ids = dev.store.projects[0].todos.map((t) => t.id);
    assert.ok(ids.includes("00-late-same-ts"));
    assert.equal(ids.length, 5);

    // Verify compareKey sanity
    assert.equal(
      compareKey({ updated_at: tieTs, id: "a-b" }, { updated_at: tieTs, id: "aB" }),
      -1,
    );

    dev.destroy();
  });
});
