import test from "node:test";
import assert from "node:assert/strict";
import * as storage from "../src/storage.js";

const legacy = [
  {
    id: "p",
    name: "Home",
    todos: [{ id: "t", title: "Read", completed: false }],
  },
];
const memory = (raw) => ({ getItem: () => raw, setItem() {} });

test("legacy optional fields migrate without inventing creation history", () => {
  assert.equal(typeof storage.readProjects, "function");
  const result = storage.readProjects(memory(JSON.stringify(legacy)));
  assert.equal(result.blocked, false);
  assert.equal(result.projects[0].todos[0].priority, "medium");
  assert.equal(result.projects[0].todos[0].createdAt, "");
});

test("corrupt local data retains original raw bytes and blocks writes", () => {
  assert.equal(typeof storage.readProjects, "function");
  const result = storage.readProjects(memory("{broken"));
  assert.equal(result.blocked, true);
  assert.equal(result.raw, "{broken");
});

test("unavailable storage and quota errors return failures without crashing", () => {
  const failure = {
    getItem() {
      throw new Error("Denied");
    },
    setItem() {
      throw new Error("Quota");
    },
  };
  assert.equal(storage.readProjects(failure).blocked, true);
  assert.equal(storage.saveProjects(legacy, failure), false);
  assert.equal(storage.saveProjects(undefined, memory(null)), false);
  assert.deepEqual(storage.loadProjects(memory(null)), []);
});

test("malformed structures are blocked; invalid legacy date text stays intact", () => {
  for (const value of [{}, [null], [{ id: "p", name: "Home", todos: {} }]]) {
    assert.equal(
      storage.readProjects(memory(JSON.stringify(value))).blocked,
      true,
    );
  }
  const projects = structuredClone(legacy);
  projects[0].todos[0].dueDate = "not-a-date";
  const loaded = storage.readProjects(memory(JSON.stringify(projects)));
  assert.equal(loaded.blocked, false);
  assert.equal(loaded.projects[0].todos[0].dueDate, "not-a-date");
});

test("versioned and legacy backups round trip IDs and user content", () => {
  const projects = storage.readProjects(
    memory(JSON.stringify(legacy)),
  ).projects;
  projects[0].todos[0].description = "<script>unsafe text stays text</script>";
  assert.deepEqual(
    storage.parseBackup(storage.exportBackup(projects)),
    projects,
  );
  assert.deepEqual(storage.parseBackup(JSON.stringify(projects)), projects);
  assert.deepEqual(storage.parseBackup("[]"), []);
});

test("import rejects unsupported versions, malformed JSON, and unsafe keys", () => {
  for (const raw of [
    "{bad",
    "{}",
    '{"format":"ledger","version":2,"projects":[]}',
    '[{"__proto__":{}}]',
    '[{"constructor":{}}]',
  ]) {
    assert.throws(() => storage.parseBackup(raw));
  }
  assert.throws(
    () => storage.parseBackup(" ".repeat(5 * 1024 * 1024 + 1)),
    /5 MB/,
  );
});

test("import rejects duplicate IDs, wrong types, and invalid optional values", () => {
  for (const change of [
    (projects) => projects[0].todos.push({ ...projects[0].todos[0] }),
    (projects) => {
      projects[0].todos[0].id = "p";
    },
    (projects) => {
      projects[0].todos[0].completed = "false";
    },
    (projects) => {
      projects[0].todos[0].dueDate = "2026-02-29";
    },
    (projects) => {
      projects[0].todos[0].priority = "urgent";
    },
    (projects) => {
      projects[0].todos[0].description = {};
    },
    (projects) => {
      projects[0].todos[0].createdAt = "yesterday";
    },
  ]) {
    const projects = structuredClone(legacy);
    change(projects);
    assert.throws(() => storage.parseBackup(JSON.stringify(projects)));
  }
});

test("import task limit is explicit", () => {
  const todos = Array.from({ length: 10001 }, (_, index) => ({
    id: `t${index}`,
    title: "Read",
  }));
  assert.throws(
    () =>
      storage.parseBackup(JSON.stringify([{ id: "p", name: "Home", todos }])),
    /10,000/,
  );
});

const validAttachment = (id = "att-1", overrides = {}) => ({
  id,
  type: "image/webp",
  width: 1200,
  height: 800,
  size: 42000,
  name: "shot.webp",
  createdAt: "2026-11-26T10:00:00.000Z",
  ...overrides,
});

test("lenient load preserves valid attachments and drops malformed, duplicate, or excess entries", () => {
  const many = Array.from({ length: 12 }, (_, i) =>
    validAttachment(`att-${i}`, {
      name: i === 0 ? "x".repeat(150) : `img-${i}.webp`,
    }),
  );
  const data = [
    {
      id: "p1",
      name: "Work",
      todos: [
        {
          id: "t1",
          title: "String attachments",
          attachments: "not-an-array",
        },
        {
          id: "t2",
          title: "Mixed attachments",
          attachments: [
            null,
            { type: "image/webp", width: 10, height: 10, size: 1, name: "a", createdAt: "" },
            validAttachment("bad-type", { type: "image/svg+xml" }),
            validAttachment("bad-dim", { width: 0 }),
            validAttachment("bad-size", { size: -5 }),
            validAttachment("good-1"),
            validAttachment("good-1"), // duplicate id dropped
            validAttachment("bad-date", { createdAt: "not-a-date" }),
          ],
        },
        {
          id: "t3",
          title: "Too many",
          attachments: many,
        },
      ],
    },
  ];
  const loaded = storage.readProjects(memory(JSON.stringify(data)));
  assert.equal(loaded.blocked, false);
  assert.deepEqual(loaded.projects[0].todos[0].attachments, []);
  assert.deepEqual(
    loaded.projects[0].todos[1].attachments.map((a) => a.id),
    ["good-1"],
  );
  assert.equal(loaded.projects[0].todos[2].attachments.length, 10);
  assert.equal(loaded.projects[0].todos[2].attachments[0].name.length, 120);
});

test("strict import rejects malformed attachment metadata, >10 cap, and duplicate attachment IDs", () => {
  const wrap = (todos) =>
    JSON.stringify({
      format: "ledger",
      version: 2,
      projects: [{ id: "p1", name: "Work", todos }],
      files: {},
    });

  for (const todos of [
    [{ id: "t1", title: "A", attachments: "oops" }],
    [{ id: "t1", title: "A", attachments: [null] }],
    [{ id: "t1", title: "A", attachments: [validAttachment("")] }],
    [{ id: "t1", title: "A", attachments: [validAttachment("a", { type: "image/svg+xml" })] }],
    [{ id: "t1", title: "A", attachments: [validAttachment("a", { width: 1.5 })] }],
    [{ id: "t1", title: "A", attachments: [validAttachment("a", { height: 0 })] }],
    [{ id: "t1", title: "A", attachments: [validAttachment("a", { size: -1 })] }],
    [{ id: "t1", title: "A", attachments: [validAttachment("a", { name: "x".repeat(121) })] }],
    [{ id: "t1", title: "A", attachments: [validAttachment("a", { createdAt: "" })] }],
    [{ id: "t1", title: "A", attachments: [validAttachment("a", { createdAt: "bad" })] }],
    [
      {
        id: "t1",
        title: "A",
        attachments: Array.from({ length: 11 }, (_, i) => validAttachment(`a${i}`)),
      },
    ],
    [
      { id: "t1", title: "A", attachments: [validAttachment("dup")] },
      { id: "t2", title: "B", attachments: [validAttachment("dup")] },
    ],
  ]) {
    assert.throws(() => storage.parseBackupBundle(wrap(todos)));
  }
});

test("v1 and v2 backups validate files, missing entries, corrupt base64, and size limits", () => {
  const projects = [
    {
      id: "p1",
      name: "Stream",
      todos: [
        {
          id: "t1",
          title: "Overlay",
          description: "",
          dueDate: "2026-11-26",
          priority: "high",
          completed: false,
          createdAt: "2026-11-26T10:00:00.000Z",
          attachments: [validAttachment("img-1"), validAttachment("img-2")],
        },
      ],
    },
  ];

  // v1 backup still accepted (without files, attachments listed as missingIds)
  const v1 = JSON.stringify({ format: "ledger", version: 1, projects });
  const parsedV1 = storage.parseBackupBundle(v1);
  assert.equal(parsedV1.version, 1);
  assert.equal(parsedV1.projects[0].todos[0].attachments.length, 2);
  assert.deepEqual(parsedV1.missingIds, ["img-1", "img-2"]);

  // v1 > 5 MB rejected
  const oversizedV1 = `${v1.slice(0, -1)}${" ".repeat(5 * 1024 * 1024)}}`;
  assert.throws(() => storage.parseBackupBundle(oversizedV1), /5 MB/);

  // v2 backup with one present file and one missing file
  const sampleBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const sampleB64 = storage.encodeBase64(sampleBytes);
  const v2 = storage.exportBackup(projects, {
    "img-1": { type: "image/webp", data: sampleB64 },
  });
  const parsedV2 = storage.parseBackupBundle(v2);
  assert.equal(parsedV2.version, 2);
  assert.deepEqual([...parsedV2.files["img-1"].bytes], [...sampleBytes]);
  assert.deepEqual(parsedV2.missingIds, ["img-2"]);

  // v2 accepts payloads larger than 5 MB (up to 150 MB)
  const largeV2 = `${v2.slice(0, -1)}${" ".repeat(5 * 1024 * 1024 + 100)}}`;
  assert.equal(storage.parseBackupBundle(largeV2).version, 2);

  // v2 > 150 MB rejected
  assert.throws(
    () => storage.parseBackupBundle(" ".repeat(storage.MAX_BACKUP_V2_BYTES + 1)),
    /150 MB/,
  );

  // Unsupported version 3 rejected
  assert.throws(
    () =>
      storage.parseBackupBundle(
        JSON.stringify({ format: "ledger", version: 3, projects: [], files: {} }),
      ),
    /version/,
  );

  // Unreferenced file rejected
  assert.throws(
    () =>
      storage.parseBackupBundle(
        storage.exportBackup(projects, {
          "unreferenced-id": { type: "image/webp", data: sampleB64 },
        }),
      ),
    /unreferenced/i,
  );

  // Disallowed file type rejected
  assert.throws(
    () =>
      storage.parseBackupBundle(
        storage.exportBackup(projects, {
          "img-1": { type: "image/svg+xml", data: sampleB64 },
        }),
      ),
    /unsupported/i,
  );

  // Corrupt base64 rejected
  for (const badData of ["", "not!base64!!", "abc", "AAAA==="]) {
    assert.throws(
      () =>
        storage.parseBackupBundle(
          storage.exportBackup(projects, {
            "img-1": { type: "image/webp", data: badData },
          }),
        ),
      /corrupt/i,
    );
  }
});

test("F005b shared normalizeProjects keeps todo-projects and backup compatibility", () => {
  assert.equal(storage.STORAGE_KEY, "todo-projects");
  const normalized = storage.normalizeProjects([
    {
      id: "p1",
      name: "Stream",
      todos: [{ id: "t1", title: "Go live", dueDate: "legacy-text" }],
    },
  ]);
  assert.equal(normalized[0].todos[0].dueDate, "legacy-text");
  assert.equal(normalized[0].todos[0].priority, "medium");
  assert.deepEqual(normalized[0].todos[0].attachments, []);
  assert.throws(
    () =>
      storage.normalizeProjects([
        { id: "dup", name: "A", todos: [{ id: "dup", title: "B" }] },
      ]),
    /unique/i,
  );
});
