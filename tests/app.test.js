import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { mountApp } from "../src/app.js";
import { exportBackup, encodeBase64 } from "../src/storage.js";
import {
  createAttachmentStore,
  createMemoryBackend,
} from "../src/attachments.js";

const html = readFileSync(
  new URL("../src/template.html", import.meta.url),
  "utf8",
);
const fixed = new Date(2026, 9, 24, 10);
let app, dom;
const old = {
  document: globalThis.document,
  window: globalThis.window,
  FormData: globalThis.FormData,
};
function setup(data, options = {}) {
  const { beforeMount, ...mountOptions } = options;
  dom = new JSDOM(html, { url: "http://localhost/" });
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
  if (data !== undefined)
    dom.window.localStorage.setItem(
      "todo-projects",
      typeof data === "string" ? data : JSON.stringify(data),
    );
  if (beforeMount) beforeMount(dom.window);
  app = mountApp({
    storage: dom.window.localStorage,
    now: () => fixed,
    ...mountOptions,
  });
  return dom.window.document;
}
const fixture = () => [
  {
    id: "p1",
    name: "Work",
    todos: [
      {
        id: "t1",
        title: "A task",
        description: "Notes to search",
        dueDate: "2026-10-24",
        priority: "high",
        completed: false,
      },
    ],
  },
  { id: "p2", name: "Home", todos: [] },
];
const $ = (selector) => document.querySelector(selector);
const click = (selector) => $(selector).click();
const input = (selector, value) => {
  $(selector).value = value;
  $(selector).dispatchEvent(new window.Event("input", { bubbles: true }));
};
const change = (selector, value) => {
  $(selector).value = value;
  $(selector).dispatchEvent(new window.Event("change", { bubbles: true }));
};
const submit = (selector) =>
  $(selector).dispatchEvent(
    new window.Event("submit", { bubbles: true, cancelable: true }),
  );
const all = () => app.store.projects.flatMap((p) => p.todos);
afterEach(() => {
  app?.destroy();
  dom?.window.close();
  Object.assign(globalThis, old);
});

test("capture, complete, Undo, and reload use the real app/storage chain", () => {
  setup();
  input("#capture-title", "Plan the garden");
  submit("#capture-form");
  assert.equal(all().length, 1);
  assert.equal(all()[0].dueDate, "2026-10-24");
  assert.match($("#tasks").textContent, /Plan the garden/);
  click('#tasks [data-action="toggle"]');
  assert.equal(all()[0].completed, true);
  assert.equal($('#tasks [data-action="toggle"]'), null);
  click("#undo");
  assert.equal(all()[0].completed, false);
  assert.equal(app.store.undoAvailable, false);
  const saved = window.localStorage.getItem("todo-projects");
  app.destroy();
  setup(saved);
  assert.equal(all()[0].title, "Plan the garden");
});
test("invalid capture preserves draft, reports an error, and stores nothing", () => {
  setup();
  input("#capture-title", "   ");
  submit("#capture-form");
  assert.equal(all().length, 0);
  assert.equal($("#capture-title").value, "   ");
  assert.match($("#capture-error").textContent, /empty/);
  assert.equal(document.activeElement.id, "capture-title");
});
test("every editable field saves atomically, moves once, and Cancel discards a draft", () => {
  setup(fixture());
  click("#tasks .task-title");
  input("#edit-title", "Revised");
  input("#edit-description", "New notes");
  $("#edit-date").value = "2026-12-31";
  $("#edit-priority").value = "low";
  $("#edit-project").value = "p2";
  submit("#task-form");
  const task = all()[0];
  assert.equal(task.id, "t1");
  assert.equal(task.title, "Revised");
  assert.equal(task.description, "New notes");
  assert.equal(task.dueDate, "2026-12-31");
  assert.equal(task.priority, "low");
  assert.equal(app.store.projects[0].todos.length, 0);
  assert.equal(app.store.projects[1].todos.length, 1);
  click('#desktop-sidebar [data-view="all"]');
  click("#tasks .task-title");
  input("#edit-title", "Never saved");
  click("#task-dialog .dialog-footer [data-close]");
  assert.equal(all()[0].title, "Revised");
});
test("create, rename, duplicate rejection, final-project deletion and Undo remain usable", () => {
  setup();
  click('#desktop-sidebar [data-action="create-project"]');
  input("#project-name", "Garden");
  submit("#project-form");
  assert.equal(app.store.projects.length, 2);
  assert.equal($("#view-title").textContent, "Garden");
  click('[data-action="rename-project"]');
  input("#project-name", " Default ");
  submit("#project-form");
  assert.match($("#project-error").textContent, /already exists/);
  assert.equal($("#project-dialog").open, true);
  input("#project-name", "Outside");
  submit("#project-form");
  assert.equal(app.store.projects[1].name, "Outside");
  click('[data-action="delete-project"]');
  click("#confirm-action");
  assert.equal(app.store.projects.length, 1);
  click('#desktop-sidebar [data-action="project"]');
  const id = app.store.projects[0].id;
  click('[data-action="delete-project"]');
  click("#confirm-action");
  assert.equal(app.store.projects[0].name, "Default");
  assert.notEqual(app.store.projects[0].id, id);
  click("#undo");
  assert.equal(app.store.projects[0].id, id);
});
test("smart views, notes search, combined filters and sort update without losing search focus", () => {
  const data = fixture();
  data[0].todos.push(
    {
      id: "t2",
      title: "Later",
      description: "Notes to search",
      dueDate: "2026-10-26",
      priority: "low",
      completed: false,
    },
    {
      id: "t3",
      title: "Undated",
      description: "",
      dueDate: "",
      priority: "medium",
      completed: true,
    },
  );
  setup(data);
  assert.equal($("#tasks .task-row")?.dataset.taskId, "t1");
  click('#desktop-sidebar [data-view="upcoming"]');
  assert.match($("#tasks").textContent, /Later/);
  assert.doesNotMatch($("#tasks").textContent, /Undated/);
  click('#desktop-sidebar [data-view="all"]');
  $("#search").focus();
  input("#search", "notes");
  assert.equal(document.activeElement.id, "search");
  assert.equal(document.querySelectorAll(".task-row").length, 2);
  change("#filter-priority", "low");
  assert.equal(document.querySelectorAll(".task-row").length, 1);
  assert.match($("#tasks").textContent, /Later/);
  click('[data-action="clear-filters"]');
  assert.equal(document.querySelectorAll(".task-row").length, 3);
  change("#sort", "title");
  assert.equal($(".task-title").textContent, "A task");
  click('#desktop-sidebar [data-view="completed"]');
  click('#tasks [data-action="toggle"]');
  assert.equal(all().find((t) => t.id === "t3").completed, false);
});
test("weekly selection shows selected open tasks and Focus completion is reversible", () => {
  setup(fixture());
  click('#week [data-day="2026-10-24"]');
  assert.equal(document.querySelectorAll(".task-row").length, 1);
  click('#tasks [data-action="focus"]');
  assert.equal($("#focus-title").textContent, "A task");
  assert.equal($("#focus-notes").textContent, "Notes to search");
  click("#focus-complete");
  assert.equal(all()[0].completed, true);
  assert.equal($("#focus-dialog").open, false);
  click("#undo");
  assert.equal(all()[0].completed, false);
});
test("shortcuts respect editable targets, and theme choice persists across a remount", () => {
  setup(fixture());
  $("#main").focus();
  document.activeElement.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "n",
      bubbles: true,
      cancelable: true,
    }),
  );
  assert.equal(document.activeElement.id, "capture-title");
  $("#capture-title").dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    }),
  );
  assert.equal(document.activeElement.id, "capture-title");
  $("#main").focus();
  document.activeElement.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    }),
  );
  assert.equal(document.activeElement.id, "search");
  click('#theme input[value="pink"]');
  assert.equal(document.documentElement.dataset.theme, "pink");
  assert.equal(window.localStorage.getItem("ledger-theme"), "pink");
  app.destroy();
  app = mountApp({ storage: dom.window.localStorage, now: () => fixed });
  assert.equal(document.documentElement.dataset.theme, "pink");
  assert.equal($("#theme input:checked").value, "pink");
});

test("head and mounted app resolve stored and unavailable preferences", () => {
  setup();
  const headScript = $("head script").textContent;
  const resolveHead = new Function("localStorage", "matchMedia", "document", headScript);
  const system = window.matchMedia();
  for (const dark of [false, true]) {
    for (const preference of ["light", "dark", "pink", "system", "invalid", null, undefined]) {
      app.destroy();
      system.matches = dark;
      const storage = {
        getItem(key) {
          if (key !== "ledger-theme") return null;
          if (preference === undefined) throw new Error("Read denied");
          return preference;
        },
      };
      const explicit = ["light", "dark", "pink"].includes(preference);
      const expected = explicit ? preference : dark ? "dark" : "light";
      const root = { dataset: {} };
      resolveHead(storage, window.matchMedia, { documentElement: root });
      assert.equal(root.dataset.theme, expected);
      app = mountApp({ storage, now: () => fixed });
      assert.equal(document.documentElement.dataset.theme, expected);
      assert.equal($("#theme input:checked").value, explicit ? preference : "system");
      system.matches = !dark;
      system.dispatchEvent(new window.Event("change"));
      assert.equal(document.documentElement.dataset.theme, explicit ? preference : dark ? "light" : "dark");
    }
  }
});

test("failed theme write keeps the active theme, task data, and Undo", () => {
  const storage = {
    getItem: (key) => window.localStorage.getItem(key),
    setItem(key, value) {
      if (key === "ledger-theme") throw new Error("Write denied");
      window.localStorage.setItem(key, value);
    },
  };
  setup(fixture(), { storage });
  click('#tasks [data-action="toggle"]');
  const saved = window.localStorage.getItem("todo-projects");
  click('#theme input[value="pink"]');
  assert.equal(document.documentElement.dataset.theme, "pink");
  assert.equal($("#theme input:checked").value, "pink");
  assert.match($("#data-error").textContent, /could not be saved/);
  assert.equal(window.localStorage.getItem("todo-projects"), saved);
  assert.equal(app.store.undoAvailable, true);
  click("#undo");
  assert.equal(all()[0].completed, false);
});

test("corrupt storage is never overwritten by startup or a failed capture", () => {
  setup("{bad");
  input("#capture-title", "A draft");
  submit("#capture-form");
  assert.equal(window.localStorage.getItem("todo-projects"), "{bad");
  assert.equal($("#capture-title").value, "A draft");
  assert.equal($("#storage-warning").hidden, false);
  assert.equal($("#export-recovery").hidden, false);
});
test("quota errors roll back, retain input, and show a persistent warning", () => {
  const data = fixture();
  const memory = {
    getItem: (key) => (key === "todo-projects" ? JSON.stringify(data) : null),
    setItem: () => {
      throw new Error("quota");
    },
  };
  setup(undefined, { storage: memory });
  input("#capture-title", "Keep this draft");
  submit("#capture-form");
  assert.equal(all().length, 1);
  assert.equal($("#capture-title").value, "Keep this draft");
  assert.match($("#storage-warning").textContent, /could not save/);
});
test("external writes block mutation and old Undo without discarding current data", () => {
  setup(fixture());
  input("#capture-title", "One more");
  submit("#capture-form");
  window.dispatchEvent(
    new window.StorageEvent("storage", {
      key: "todo-projects",
      newValue: "[]",
    }),
  );
  assert.equal(app.store.undoAvailable, false);
  assert.match($("#storage-warning").textContent, /another tab/);
  input("#capture-title", "Blocked");
  submit("#capture-form");
  assert.equal(all().length, 2);
  assert.equal($("#capture-title").value, "Blocked");
});
test("backup import validates, cancellation preserves state, confirmation replaces and Undo restores", async () => {
  setup(fixture());
  click('#desktop-sidebar [data-action="settings"]');
  const backup = exportBackup([
    { id: "replacement", name: "Restored", todos: [] },
  ]);
  const choose = async (text) => {
    Object.defineProperty($("#import-file"), "files", {
      configurable: true,
      value: [{ size: text.length, text: async () => text }],
    });
    $("#import-file").dispatchEvent(
      new window.Event("change", { bubbles: true }),
    );
    await new Promise((resolve) => setImmediate(resolve));
  };
  await choose("{oops");
  assert.match($("#data-error").textContent, /valid JSON/);
  assert.equal(all().length, 1);
  await choose(backup);
  assert.equal($("#confirm-dialog").open, true);
  click("#confirm-dialog [data-close]");
  assert.equal(all().length, 1);
  await choose(backup);
  click("#confirm-action");
  assert.equal(app.store.projects[0].id, "replacement");
  click("#undo");
  assert.equal(all()[0].id, "t1");
});
test("untrusted imported titles and notes are text, with no injected elements", () => {
  const data = fixture();
  data[0].name = "<b>Work</b>";
  data[0].todos[0].title = "<img src=x onerror=alert(1)>";
  data[0].todos[0].description = "<script>bad()</script>";
  setup(data);
  assert.equal(document.querySelector("#tasks img"), null);
  click('#tasks [data-action="notes"]');
  assert.equal(document.querySelector("#tasks script"), null);
  assert.match($("#tasks").textContent, /<script>/);
});

test("project and selected-day filters intersect rather than overriding a selection", () => {
  setup(fixture());
  click('#desktop-sidebar [data-project-id="p1"]');
  change("#filter-project", "p2");
  assert.equal(document.querySelectorAll(".task-row").length, 0);
  click('#desktop-sidebar [data-view="today"]');
  click('#week [data-day="2026-10-24"]');
  change("#filter-status", "completed");
  assert.equal(document.querySelectorAll(".task-row").length, 0);
});

const weekDates = () =>
  [...document.querySelectorAll("#week [data-day]")].map((day) => day.dataset.day);
const nextWeek = '#week [aria-label="Next week"]';
const previousWeek = '#week [aria-label="Previous week"]';
const returnToday = '#week [data-view="today"]';

test("week paging preserves the list and draft through DST, selection and Today reset", () => {
  const projects = fixture();
  const task = projects[0].todos[0];
  projects[0].todos.push(
    { ...task, id: "future", title: "Future open", dueDate: "2026-11-07" },
    { ...task, id: "done", title: "Future done", dueDate: "2026-11-07", completed: true },
  );
  setup(projects);
  const initial = weekDates();
  input("#capture-title", "Keep this draft");
  change("#capture-date", "2026-11-02");
  change("#filter-priority", "high");
  $(nextWeek).focus();
  click(nextWeek);
  assert.deepEqual([weekDates()[0], weekDates().at(-1)], ["2026-10-31", "2026-11-06"]);
  click(nextWeek);
  assert.deepEqual([weekDates()[0], weekDates().at(-1)], ["2026-11-07", "2026-11-13"]);
  assert.equal(document.activeElement, $(nextWeek));
  assert.match($("#tasks").textContent, /A task/);
  assert.equal($("#capture-title").value, "Keep this draft");
  assert.equal($("#capture-date").value, "2026-11-02");
  assert.equal($("#filter-priority").value, "high");

  const due = '#week [data-day="2026-11-07"]';
  assert.match($(due).getAttribute("aria-label"), /1 open task$/);
  click(due);
  assert.equal(document.activeElement, $(due));
  assert.equal($(due).getAttribute("aria-pressed"), "true");
  assert.match($("#tasks").textContent, /Future open/);
  assert.doesNotMatch($("#tasks").textContent, /Future done/);
  assert.equal($("#capture-date").value, "2026-11-07");
  assert.equal($("#filter-priority").value, "high");

  const empty = '#week [data-day="2026-11-08"]';
  assert.match($(empty).getAttribute("aria-label"), /0 open tasks$/);
  click(empty);
  assert.equal(document.activeElement, $(empty));
  assert.equal($("#capture-date").value, "2026-11-08");
  assert.match($("#view-title").textContent, /Nov.*8/);
  assert.equal(document.querySelectorAll(".task-row").length, 0);
  click(previousWeek);
  click(previousWeek);
  assert.deepEqual(weekDates(), initial);
  assert.equal(app.state.day, "2026-11-08");
  click(returnToday);
  assert.equal($("#view-title").textContent, "Today");
  assert.equal($("#capture-date").value, "2026-10-24");
  assert.match($("#tasks").textContent, /A task/);
  assert.equal($("#capture-title").value, "Keep this draft");
  click('#desktop-sidebar [data-view="all"]');
  assert.equal($("#week").hidden, true);
});

test("Upcoming pages across December and January and Today returns to the live window", () => {
  setup(undefined, { now: () => new Date(2026, 11, 24, 10) });
  click('#desktop-sidebar [data-view="upcoming"]');
  click(nextWeek);
  assert.deepEqual([weekDates()[0], weekDates().at(-1)], ["2026-12-31", "2027-01-06"]);
  assert.match($("#week-range").textContent, /2026.*2027/);
  assert.equal($("#week-range").getAttribute("aria-live"), "polite");
  assert.equal($("#view-title").textContent, "Upcoming");
  click(returnToday);
  assert.deepEqual([weekDates()[0], weekDates().at(-1)], ["2026-12-24", "2026-12-30"]);
});

test("overnight refresh advances the automatic Today date and preserves an explicit date", () => {
  let clock = new Date(2026, 9, 24, 23, 59);
  setup(fixture(), { now: () => clock });
  clock = new Date(2026, 9, 25, 0, 1);
  window.dispatchEvent(new window.Event("focus"));
  assert.equal($("#capture-date").value, "2026-10-25");
  assert.equal(weekDates()[0], "2026-10-25");
  assert.equal($("#week .is-today").dataset.day, "2026-10-25");
  click(nextWeek);
  click(previousWeek);
  change("#capture-date", "2026-11-02");
  clock = new Date(2026, 9, 26, 0, 1);
  window.dispatchEvent(new window.Event("focus"));
  assert.equal($("#capture-date").value, "2026-11-02");
  assert.equal(weekDates()[0], "2026-10-25");
  assert.equal($("#week .is-today").dataset.day, "2026-10-26");
  click('#week [data-day="2026-10-25"]');
  change("#capture-date", "2026-11-03");
  clock = new Date(2026, 9, 27, 0, 1);
  document.dispatchEvent(new window.Event("visibilitychange"));
  assert.equal(weekDates()[0], "2026-10-25");
  assert.equal(app.state.day, "2026-10-25");
  assert.equal($("#capture-date").value, "2026-11-03");
  assert.equal($("#week .is-today").dataset.day, "2026-10-27");
  click(returnToday);
  clock = new Date(2026, 9, 28, 0, 1);
  document.dispatchEvent(new window.Event("visibilitychange"));
  assert.equal(weekDates()[0], "2026-10-28");
  assert.equal($("#capture-date").value, "2026-10-28");
});

test("closing settings cancels a pending file read without interrupting a new edit", async () => {
  setup(fixture());
  click('#desktop-sidebar [data-action="settings"]');
  let finishRead;
  const reading = new Promise((resolve) => {
    finishRead = resolve;
  });
  Object.defineProperty($("#import-file"), "files", {
    configurable: true,
    value: [{ size: 1, text: () => reading }],
  });
  $("#import-file").dispatchEvent(
    new window.Event("change", { bubbles: true }),
  );
  click("#settings-dialog [data-close]");
  click("#tasks .task-title");
  input("#edit-title", "Keep this unsaved draft");
  finishRead(
    exportBackup([{ id: "replacement", name: "Replacement", todos: [] }]),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal($("#task-dialog").open, true);
  assert.equal($("#confirm-dialog").open, false);
  assert.equal($("#edit-title").value, "Keep this unsaved draft");
  assert.equal(all()[0].id, "t1");
});

test("a large ledger and long untrusted text stay searchable without duplicating entries", () => {
  const projects = Array.from({ length: 30 }, (_, p) => ({
    id: `project-${p}`,
    name: `Project ${p} — ${"Long name ".repeat(5)}`,
    todos: Array.from({ length: 20 }, (_, t) => ({
      id: `task-${p}-${t}`,
      title: `Task ${p}/${t} ${"<tag>長い文字".repeat(30)}`,
      description: `Context for project ${p} entry ${t}`,
      dueDate: "2026-10-24",
      priority: "medium",
      completed: false,
    })),
  }));
  setup(projects);
  assert.equal(document.querySelectorAll(".task-row").length, 600);
  input("#search", "Context for project 29 entry 19");
  assert.equal(document.querySelectorAll(".task-row").length, 1);
  assert.equal($(".task-row").dataset.taskId, "task-29-19");
  assert.equal(document.querySelector("#tasks tag"), null);
  assert.equal(all().length, 600);
});

test("rapid repeated capture submissions never duplicate the same entry", () => {
  setup();
  input("#capture-title", "Capture this once");
  for (let i = 0; i < 10; i++) submit("#capture-form");
  assert.equal(all().length, 1);
  assert.equal(all()[0].title, "Capture this once");
});

const press = (target, key) => {
  const event = new window.KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
};

test("Calendar entry points, count-free nav, month paging across Dec/Jan, This month, and return to Today", () => {
  const data = fixture();
  data[0].todos.push(
    {
      id: "dec-1",
      title: "December stream",
      description: "",
      dueDate: "2026-12-02",
      priority: "high",
      completed: false,
    },
    {
      id: "jan-1",
      title: "New year kickoff",
      description: "",
      dueDate: "2027-01-05",
      priority: "medium",
      completed: false,
    },
  );
  setup(data, { now: () => new Date(2026, 10, 26, 10) });

  // Nav item in desktop sidebar & mobile drawer is count-free, placed after Upcoming
  const desktopLinks = [...document.querySelectorAll("#desktop-sidebar .nav-link")];
  assert.deepEqual(
    desktopLinks.slice(0, 5).map((n) => n.dataset.view),
    ["today", "upcoming", "calendar", "all", "completed"],
  );
  const calNav = $('#desktop-sidebar [data-view="calendar"]');
  assert.equal(calNav.querySelector(".nav-count"), null);

  // Reachable from week-strip Calendar button
  click('#week [data-view="calendar"]');
  assert.equal(app.state.view, "calendar");
  assert.equal($("#view-title").textContent, "Calendar");
  assert.match($("#calendar-month").textContent, /November 2026/);
  assert.equal($("#calendar").hidden, false);
  assert.equal($("#week").hidden, true);
  assert.equal($("#daily-brief").hidden, true);
  assert.equal($("#filter-due").disabled, true);
  assert.match($("#filter-due-label").textContent, /unavailable/i);
  assert.equal(
    $('#desktop-sidebar [data-view="calendar"]').getAttribute("aria-current"),
    "page",
  );

  // Page forward to December 2026 and January 2027, then back
  click('#calendar [data-action="next-month"]');
  assert.match($("#calendar-month").textContent, /December 2026/);
  assert.match($('#calendar-grid [data-day="2026-12-02"]').textContent, /December stream/);
  click('#calendar [data-action="next-month"]');
  assert.match($("#calendar-month").textContent, /January 2027/);
  assert.match($('#calendar-grid [data-day="2027-01-05"]').textContent, /New year kickoff/);
  click('#calendar [data-action="previous-month"]');
  assert.match($("#calendar-month").textContent, /December 2026/);

  // Selecting a trailing neighbouring-month day switches calendarMonth
  click('#calendar-grid [data-day="2027-01-01"]');
  assert.match($("#calendar-month").textContent, /January 2027/);
  assert.equal(app.state.day, "2027-01-01");
  assert.equal(
    $('#calendar-grid [data-day="2027-01-01"]').getAttribute("aria-pressed"),
    "true",
  );

  // This month returns to November 2026 and clears selection
  click('#calendar [data-action="this-month"]');
  assert.match($("#calendar-month").textContent, /November 2026/);
  assert.equal(app.state.day, "");
  assert.equal($("#calendar-day-heading").hidden, true);
  assert.equal($("#capture-date").value, "2026-11-26");

  // Leaving Calendar restores Today and week strip, re-enables due filter
  click('#desktop-sidebar [data-view="today"]');
  assert.equal($("#view-title").textContent, "Today");
  assert.equal($("#calendar").hidden, true);
  assert.equal($("#week").hidden, false);
  assert.equal($("#daily-brief").hidden, false);
  assert.equal($("#filter-due").disabled, false);
  assert.equal($("#filter-due-label").textContent, "Due date");

  // Reachable from mobile drawer too
  click('[data-action="navigation"]');
  click('#mobile-sidebar [data-view="calendar"]');
  assert.equal(app.state.view, "calendar");
  assert.equal($("#navigation-dialog").open, false);
});

test("Calendar briefs, details, complete + Undo, edit date move, empty day, capture, and filters", () => {
  const data = [
    {
      id: "p1",
      name: "Stream",
      todos: [
        {
          id: "t-low",
          title: "Check lights",
          description: "Warm key light",
          dueDate: "2026-11-26",
          priority: "low",
          completed: false,
        },
        {
          id: "t-high",
          title: "<img src=x onerror=alert(1)>",
          description: "Safety check",
          dueDate: "2026-11-26",
          priority: "high",
          completed: false,
        },
        {
          id: "t-med",
          title: "Soundcheck",
          description: "",
          dueDate: "2026-11-26",
          priority: "medium",
          completed: false,
        },
        {
          id: "t-done",
          title: "Schedule tweet",
          description: "",
          dueDate: "2026-11-26",
          priority: "high",
          completed: true,
        },
        {
          id: "t-extra",
          title: "Extra task",
          description: "",
          dueDate: "2026-11-26",
          priority: "low",
          completed: false,
        },
        {
          id: "t-undated",
          title: "Someday idea",
          description: "",
          dueDate: "",
          priority: "medium",
          completed: false,
        },
      ],
    },
    { id: "p2", name: "Personal", todos: [] },
  ];
  setup(data, { now: () => new Date(2026, 10, 26, 10) });
  click('#desktop-sidebar [data-view="calendar"]');

  const nov26 = $('#calendar-grid [data-day="2026-11-26"]');
  assert.equal(nov26.getAttribute("aria-current"), "date");
  assert.equal(
    nov26.getAttribute("aria-label"),
    "Thursday, November 26, 2026: 4 open, 1 done",
  );
  assert.equal(nov26.querySelector("img"), null);
  const briefTitles = [...nov26.querySelectorAll(".calendar-item")].map(
    (el) => el.textContent,
  );
  assert.deepEqual(briefTitles, [
    "<img src=x onerror=alert(1)>",
    "Soundcheck",
    "Check lights",
  ]);
  assert.equal(nov26.querySelector(".calendar-more").textContent, "+2 more");

  // Select Nov 26: shows full details (open first, completed last)
  click('#calendar-grid [data-day="2026-11-26"]');
  assert.equal($("#calendar-day-heading").textContent, "Thursday, November 26, 2026");
  const detailIds = [...document.querySelectorAll("#tasks .task-row")].map(
    (r) => r.dataset.taskId,
  );
  assert.deepEqual(detailIds, ["t-high", "t-med", "t-low", "t-extra", "t-done"]);

  // Complete a task from details: grid + details update, selection & focus stay, Undo restores
  click('#tasks [data-task-id="t-med"][data-action="toggle"]');
  assert.equal(app.state.day, "2026-11-26");
  assert.equal(document.activeElement.dataset.taskId, "t-med");
  assert.equal(document.activeElement.dataset.action, "toggle");
  assert.equal(
    $('#calendar-grid [data-day="2026-11-26"]').getAttribute("aria-label"),
    "Thursday, November 26, 2026: 3 open, 2 done",
  );
  click("#undo");
  assert.equal(
    $('#calendar-grid [data-day="2026-11-26"]').getAttribute("aria-label"),
    "Thursday, November 26, 2026: 4 open, 1 done",
  );

  // Move a task to Nov 27 via edit dialog: leaves Nov 26 details, appears on Nov 27
  click('#tasks [data-task-id="t-extra"][data-action="edit"]');
  $("#edit-date").value = "2026-11-27";
  submit("#task-form");
  assert.equal(document.querySelectorAll("#tasks .task-row").length, 4);
  assert.match($('#calendar-grid [data-day="2026-11-27"]').textContent, /Extra task/);

  // Empty day shows "Nothing due this day." and capture adds right onto it
  click('#calendar-grid [data-day="2026-11-28"]');
  assert.equal(
    $('#calendar-grid [data-day="2026-11-28"]').getAttribute("aria-label"),
    "Saturday, November 28, 2026: no tasks",
  );
  assert.match($("#tasks").textContent, /Nothing due this day\./);
  assert.equal($("#capture-date").value, "2026-11-28");
  input("#capture-title", "Saturday setup");
  submit("#capture-form");
  assert.match($('#calendar-grid [data-day="2026-11-28"]').textContent, /Saturday setup/);
  assert.match($("#tasks").textContent, /Saturday setup/);

  // Search with no matches narrows briefs and shows filtered empty state with Clear filters
  input("#search", "nonexistent-xyz");
  assert.equal(document.querySelectorAll("#calendar-grid .calendar-item").length, 0);
  assert.match($("#tasks").textContent, /Nothing matches/);
  assert.ok($('#tasks [data-action="clear-filters"]'));
  click('#tasks [data-action="clear-filters"]');
  assert.equal(app.state.day, "2026-11-28");
  assert.match($("#tasks").textContent, /Saturday setup/);
});

test("Calendar keyboard roving tabindex, arrows, Home/End, PageUp/PageDown clamping and month crossing", () => {
  setup(fixture(), { now: () => new Date(2026, 0, 31, 10) }); // Jan 31, 2026 (Saturday)
  click('#desktop-sidebar [data-view="calendar"]');

  // Exactly one tab stop in the grid, starting on today
  const tabStops = document.querySelectorAll('#calendar-grid [tabindex="0"]');
  assert.equal(tabStops.length, 1);
  assert.equal(tabStops[0].dataset.day, "2026-01-31");

  tabStops[0].focus();
  // Home jumps to Sunday of that week (Jan 25)
  press(document.activeElement, "Home");
  assert.equal(document.activeElement.dataset.day, "2026-01-25");
  assert.equal(document.querySelectorAll('#calendar-grid [tabindex="0"]').length, 1);

  // End jumps back to Saturday (Jan 31)
  press(document.activeElement, "End");
  assert.equal(document.activeElement.dataset.day, "2026-01-31");

  // PageDown from Jan 31 clamps to Feb 28 and keeps focus
  press(document.activeElement, "PageDown");
  assert.match($("#calendar-month").textContent, /February 2026/);
  assert.equal(document.activeElement.dataset.day, "2026-02-28");

  // ArrowRight crosses month edge into March 2026 and focuses Mar 1
  press(document.activeElement, "ArrowRight");
  assert.match($("#calendar-month").textContent, /March 2026/);
  assert.equal(document.activeElement.dataset.day, "2026-03-01");

  // ArrowDown moves +7 days, ArrowUp -7, ArrowLeft crosses back to Feb 28
  press(document.activeElement, "ArrowDown");
  assert.equal(document.activeElement.dataset.day, "2026-03-08");
  press(document.activeElement, "ArrowUp");
  assert.equal(document.activeElement.dataset.day, "2026-03-01");
  press(document.activeElement, "ArrowLeft");
  assert.match($("#calendar-month").textContent, /February 2026/);
  assert.equal(document.activeElement.dataset.day, "2026-02-28");

  // PageUp returns to January 2026 on Jan 28
  press(document.activeElement, "PageUp");
  assert.match($("#calendar-month").textContent, /January 2026/);
  assert.equal(document.activeElement.dataset.day, "2026-01-28");

  // Space selects the focused day
  press(document.activeElement, " ");
  assert.equal(app.state.day, "2026-01-28");
  assert.equal(document.activeElement.getAttribute("aria-pressed"), "true");
  assert.equal($("#calendar-day-heading").textContent, "Wednesday, January 28, 2026");

  // Global shortcut N still works from calendar day button
  press(document.activeElement, "n");
  assert.equal(document.activeElement.id, "capture-title");
});

test("Calendar midnight rollover moves auto month to new month and preserves browsed month or selected day", () => {
  let clock = new Date(2026, 10, 30, 23, 59); // Nov 30, 2026
  setup(fixture(), { now: () => clock });
  click('#desktop-sidebar [data-view="calendar"]');
  assert.match($("#calendar-month").textContent, /November 2026/);
  assert.equal($("#calendar-grid .is-today").dataset.day, "2026-11-30");

  // Auto mode (calendarMonth unset): midnight rolls to Dec 2026 and Dec 1
  clock = new Date(2026, 11, 1, 0, 1);
  window.dispatchEvent(new window.Event("focus"));
  assert.match($("#calendar-month").textContent, /December 2026/);
  assert.equal($("#calendar-grid .is-today").dataset.day, "2026-12-01");
  assert.equal($("#capture-date").value, "2026-12-01");

  // Explicitly browsed month + selected day stay fixed across month-end rollover
  click('#calendar-grid [data-day="2026-12-15"]');
  click('#calendar [data-action="previous-month"]');
  assert.match($("#calendar-month").textContent, /November 2026/);
  assert.equal(app.state.day, "2026-12-15");

  clock = new Date(2027, 0, 1, 0, 1);
  document.dispatchEvent(new window.Event("visibilitychange"));
  assert.match($("#calendar-month").textContent, /November 2026/);
  assert.equal(app.state.day, "2026-12-15");
  assert.equal($("#capture-date").value, "2026-12-15");

  // Paging to Jan 2027 shows real today marker on Jan 1
  click('#calendar [data-action="next-month"]');
  click('#calendar [data-action="next-month"]');
  assert.match($("#calendar-month").textContent, /January 2027/);
  assert.equal($("#calendar-grid .is-today").dataset.day, "2027-01-01");
});

test("Calendar storage write failure while completing from details leaves grid unchanged", () => {
  const data = [
    {
      id: "p1",
      name: "Work",
      todos: [
        {
          id: "t1",
          title: "Persist me",
          description: "",
          dueDate: "2026-11-26",
          priority: "high",
          completed: false,
        },
      ],
    },
  ];
  const storage = {
    getItem: (key) => (key === "todo-projects" ? JSON.stringify(data) : null),
    setItem: () => {
      throw new Error("quota");
    },
  };
  setup(undefined, { storage, now: () => new Date(2026, 10, 26, 10) });
  click('#desktop-sidebar [data-view="calendar"]');
  click('#calendar-grid [data-day="2026-11-26"]');
  click('#tasks [data-task-id="t1"][data-action="toggle"]');
  assert.equal(all()[0].completed, false);
  assert.equal(
    $('#calendar-grid [data-day="2026-11-26"]').getAttribute("aria-label"),
    "Thursday, November 26, 2026: 1 open, 0 done",
  );
  assert.match($("#storage-warning").textContent, /could not save/);
});

const flush = async (turns = 4) => {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function stubPrepareImage(file) {
  if (!file || !file.type?.startsWith("image/") || file.type === "image/svg+xml") {
    return Promise.reject(new Error("Only images can be attached."));
  }
  if (file.size > 25 * 1024 * 1024) {
    return Promise.reject(new Error("Images must be 25 MB or smaller."));
  }
  if (file.corrupt) {
    return Promise.reject(new Error("This image could not be read."));
  }
  const bytes = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);
  const blob = new Blob([bytes], { type: "image/webp" });
  return Promise.resolve({
    blob,
    type: "image/webp",
    width: Math.min(file.width || 1600, 2048),
    height: Math.min(file.height || 900, 2048),
    size: blob.size,
    name: file.name || "pasted-image",
  });
}

let urlSpySeq = 0;
function installUrlSpy() {
  const created = [];
  const revoked = [];
  window.URL.createObjectURL = () => {
    const url = `blob:test-${++urlSpySeq}`;
    created.push(url);
    return url;
  };
  window.URL.revokeObjectURL = (url) => {
    revoked.push(url);
  };
  return { created, revoked };
}

function dispatchFileInput(files) {
  Object.defineProperty($("#edit-images-input"), "files", {
    configurable: true,
    value: files,
  });
  $("#edit-images-input").dispatchEvent(
    new window.Event("change", { bubbles: true }),
  );
}

test("F004 editor add (picker, paste, drop), mixed errors, 10 cap, Cancel cleans pending, Save keeps metadata only", async () => {
  const backend = createMemoryBackend();
  const attachments = createAttachmentStore({ backend });
  setup(fixture(), { attachments, prepareImage: stubPrepareImage });
  const urls = installUrlSpy();

  click("#tasks .task-title");
  assert.equal($("#task-dialog").open, true);

  // Picker with mixed valid + invalid (PDF, SVG, >25MB) -> valid adds, invalid shows errors
  dispatchFileInput([
    { name: "photo1.png", type: "image/png", size: 1000, width: 4000, height: 3000 },
    { name: "doc.pdf", type: "application/pdf", size: 500 },
    { name: "icon.svg", type: "image/svg+xml", size: 200 },
    { name: "huge.png", type: "image/png", size: 26 * 1024 * 1024 },
    { name: "<img src=x onerror=alert(1)>.png", type: "image/png", size: 800 },
  ]);
  await flush();
  assert.equal(document.querySelectorAll("#edit-images-list .editor-thumb-item").length, 2);
  assert.match($("#edit-images-errors").textContent, /Only images can be attached/);
  assert.match($("#edit-images-errors").textContent, /25 MB/);
  // Untrusted filename rendered as text only, no injected img element with onerror
  const names = [...document.querySelectorAll(".editor-thumb-name")].map((n) => n.textContent);
  assert.ok(names.includes("<img src=x onerror=alert(1)>.png"));

  // Text-only paste inside title field is NOT prevented
  $("#edit-title").focus();
  const textPaste = new window.Event("paste", { bubbles: true, cancelable: true });
  textPaste.clipboardData = {
    items: [{ kind: "string", type: "text/plain" }],
    files: [],
  };
  $("#edit-title").dispatchEvent(textPaste);
  assert.equal(textPaste.defaultPrevented, false);

  // Image paste while focused in #edit-title attaches image and prevents garbage text
  const imgPaste = new window.Event("paste", { bubbles: true, cancelable: true });
  const pastedFile = { name: "clip.png", type: "image/png", size: 400 };
  imgPaste.clipboardData = {
    items: [
      { kind: "string", type: "text/plain" },
      { kind: "file", type: "image/png", getAsFile: () => pastedFile },
    ],
    files: [pastedFile],
  };
  $("#edit-title").dispatchEvent(imgPaste);
  assert.equal(imgPaste.defaultPrevented, true);
  await flush();
  assert.equal(document.querySelectorAll("#edit-images-list .editor-thumb-item").length, 3);

  // Cancel deletes all 3 pending blobs and leaves task unchanged
  click("#task-dialog .dialog-footer [data-close]");
  await flush();
  assert.equal(all()[0].attachments.length, 0);
  assert.deepEqual(await attachments.keys(), []);

  // Reopen, add via drop + picker up to 10 + 1 over cap
  click("#tasks .task-title");
  const dropEvent = new window.Event("drop", { bubbles: true, cancelable: true });
  dropEvent.dataTransfer = {
    files: [{ name: "dropped.png", type: "image/png", size: 500 }],
  };
  $("#editor-dropzone").dispatchEvent(dropEvent);
  await flush();
  assert.equal(document.querySelectorAll("#edit-images-list .editor-thumb-item").length, 1);

  const tenMore = Array.from({ length: 10 }, (_, i) => ({
    name: `batch-${i}.png`,
    type: "image/png",
    size: 500,
  }));
  dispatchFileInput(tenMore);
  await flush(15);
  assert.equal(document.querySelectorAll("#edit-images-list .editor-thumb-item").length, 10);
  assert.match($("#edit-images-errors").textContent, /up to 10 images/);

  // Save persists metadata ONLY in localStorage (no image bytes/base64)
  submit("#task-form");
  await flush();
  assert.equal(all()[0].attachments.length, 10);
  assert.equal((await attachments.keys()).length, 10);
  const rawStorage = window.localStorage.getItem("todo-projects");
  assert.ok(rawStorage.includes("dropped.png"));
  assert.ok(rawStorage.length < 4000);
  assert.ok(urls.revoked.length > 0);
});

test("F004 row indicator, expanded strip, Calendar day strip, Focus strip, viewer ←/→/Esc/focus return, remove + Undo, GC", async () => {
  const oldCreatedAt = new Date(fixed.getTime() - 48 * 60 * 60 * 1000).toISOString();
  const youngCreatedAt = new Date(fixed.getTime() - 5 * 60 * 1000).toISOString();
  const backend = createMemoryBackend({
    initial: [
      ["img-1", new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" }), oldCreatedAt],
      ["img-2", new Blob([new Uint8Array([4, 5, 6])], { type: "image/webp" }), oldCreatedAt],
      ["orphan-old", new Blob([new Uint8Array([7, 8])], { type: "image/webp" }), oldCreatedAt],
      ["orphan-young", new Blob([new Uint8Array([9, 10])], { type: "image/webp" }), youngCreatedAt],
    ],
  });
  const attachments = createAttachmentStore({ backend });

  const data = fixture();
  data[0].todos[0].attachments = [
    {
      id: "img-1",
      type: "image/webp",
      width: 800,
      height: 600,
      size: 3,
      name: "first.webp",
      createdAt: "2026-10-24T10:00:00.000Z",
    },
    {
      id: "img-2",
      type: "image/webp",
      width: 640,
      height: 480,
      size: 3,
      name: "second.webp",
      createdAt: "2026-10-24T10:01:00.000Z",
    },
  ];

  setup(data, { attachments, prepareImage: stubPrepareImage });
  const urls = installUrlSpy();
  await app.startupReady;

  // Startup GC deleted old orphan, kept referenced img-1 & img-2 and young orphan (another tab's unsaved image)
  assert.deepEqual((await attachments.keys()).sort(), ["img-1", "img-2", "orphan-young"]);

  // Row shows count indicator "2 images"
  assert.match($("#tasks .task-meta").textContent, /2 images/);
  assert.equal($("#tasks .task-thumbs"), null);

  // Expanding notes shows thumbnail strip
  click('#tasks [data-action="notes"]');
  await flush();
  const thumbs = [...document.querySelectorAll("#tasks .task-thumbs .thumb-button")];
  assert.equal(thumbs.length, 2);
  assert.equal(thumbs[0].querySelector("img").alt, "Image 1 for A task");

  // Open viewer from first thumbnail, check counter, Next, ArrowLeft, Esc, focus return, URL revoke
  thumbs[0].focus();
  thumbs[0].click();
  await flush();
  assert.equal($("#image-dialog").open, true);
  assert.equal($("#image-dialog-counter").textContent, "1 of 2");
  assert.equal($("#image-dialog-name").textContent, "first.webp");
  assert.equal($("#image-dialog-prev").disabled, true);
  assert.equal($("#image-dialog-next").disabled, false);

  click("#image-dialog-next");
  await flush();
  assert.equal($("#image-dialog-counter").textContent, "2 of 2");
  assert.equal($("#image-dialog-name").textContent, "second.webp");
  assert.equal($("#image-dialog-next").disabled, true);

  press($("#image-dialog"), "ArrowLeft");
  await flush();
  assert.equal($("#image-dialog-counter").textContent, "1 of 2");

  const revokedBeforeClose = urls.revoked.length;
  press($("#image-dialog"), "Escape");
  assert.equal($("#image-dialog").open, false);
  assert.equal(document.activeElement, thumbs[0]);
  assert.ok(urls.revoked.length > revokedBeforeClose);

  // Calendar day details shows thumbnail strip without expanding notes
  click('#desktop-sidebar [data-view="calendar"]');
  click('#calendar-grid [data-day="2026-10-24"]');
  await flush();
  assert.equal(document.querySelectorAll("#tasks .task-thumbs .thumb-button").length, 2);

  // Focus dialog shows thumbnail strip and opening viewer does NOT close Focus
  click('#tasks [data-action="focus"]');
  await flush();
  assert.equal($("#focus-dialog").open, true);
  const focusThumb = $("#focus-attachments .thumb-button");
  assert.ok(focusThumb);
  focusThumb.focus();
  focusThumb.click();
  await flush();
  assert.equal($("#image-dialog").open, true);
  assert.equal($("#focus-dialog").open, true);
  click("#image-dialog-close");
  assert.equal($("#image-dialog").open, false);
  assert.equal($("#focus-dialog").open, true);
  assert.equal(document.activeElement, focusThumb);
  click("#focus-dialog [data-close]");

  // Remove image + Save, then Undo -> image restored & blob still present
  click("#tasks .task-title");
  await flush();
  click('#edit-images-list [data-attachment-id="img-1"][data-action="remove-editor-image"]');
  submit("#task-form");
  assert.equal(all()[0].attachments.length, 1);
  assert.ok(await attachments.get("img-1"));
  click("#undo");
  assert.equal(all()[0].attachments.length, 2);
  assert.ok(await attachments.get("img-1"));

  // Delete task + Undo restores images; delete + reload runs startup GC
  click("#tasks .task-title");
  click("#delete-task");
  assert.equal(all().length, 0);
  click("#undo");
  assert.equal(all().length, 1);
  assert.equal(all()[0].attachments.length, 2);

  click("#tasks .task-title");
  click("#delete-task");
  const savedAfterDelete = window.localStorage.getItem("todo-projects");
  app.destroy();
  setup(savedAfterDelete, { attachments, prepareImage: stubPrepareImage });
  await app.startupReady;
  assert.deepEqual(await attachments.keys(), ["orphan-young"]);

  // Reloading after the 24 h grace period clears the remaining young orphan too
  app.destroy();
  setup(savedAfterDelete, {
    attachments,
    prepareImage: stubPrepareImage,
    now: () => new Date(fixed.getTime() + 25 * 60 * 60 * 1000),
  });
  await app.startupReady;
  assert.deepEqual(await attachments.keys(), []);
});

test("F004 missing blob placeholder, unavailable backend, quota error, and blocked storage skip GC", async () => {
  // Missing blob shows placeholder in strip and viewer
  const backend = createMemoryBackend();
  const attachments = createAttachmentStore({ backend });
  const data = fixture();
  data[0].todos[0].attachments = [
    {
      id: "missing-id",
      type: "image/webp",
      width: 500,
      height: 500,
      size: 100,
      name: "gone.webp",
      createdAt: "2026-10-24T10:00:00.000Z",
    },
  ];
  setup(data, { attachments, prepareImage: stubPrepareImage });
  click('#tasks [data-action="notes"]');
  await flush();
  assert.match($("#tasks .task-thumbs").textContent, /Image not on this device/);
  click("#tasks .task-thumbs .thumb-button");
  await flush();
  assert.equal($("#image-dialog-missing").hidden, false);
  assert.match($("#image-dialog-missing").textContent, /Image not on this device/);
  click("#image-dialog-close");

  // Quota error on put shows message and adds nothing
  backend.quotaExceeded = true;
  click("#tasks .task-title");
  dispatchFileInput([{ name: "big.png", type: "image/png", size: 500 }]);
  await flush();
  assert.match($("#edit-images-errors").textContent, /Not enough browser storage/);
  assert.equal(document.querySelectorAll("#edit-images-list .editor-thumb-item").length, 1);
  click("#task-dialog .dialog-footer [data-close]");
  app.destroy();

  // Unavailable backend disables Add images with reason, keeps placeholders
  const offline = createAttachmentStore({
    backend: createMemoryBackend({ available: false }),
  });
  setup(data, { attachments: offline, prepareImage: stubPrepareImage });
  click("#tasks .task-title");
  assert.equal($("#edit-add-images").disabled, true);
  assert.match($("#edit-images-unavailable").textContent, /can't be saved in this browser window/);
  app.destroy();

  // Blocked storage never runs GC (even for old blobs) and disables Add images
  const preservedBackend = createMemoryBackend({
    initial: [
      [
        "keep-during-recovery",
        new Blob(["x"], { type: "image/webp" }),
        new Date(fixed.getTime() - 48 * 60 * 60 * 1000).toISOString(),
      ],
    ],
  });
  const preservedStore = createAttachmentStore({ backend: preservedBackend });
  setup("{corrupt-json", { attachments: preservedStore, prepareImage: stubPrepareImage });
  await app.startupReady;
  assert.deepEqual(await preservedStore.keys(), ["keep-during-recovery"]);
});

test("F004 backup v2 export/import round trip, missing images count, corrupt rejection, and blob rollback", async () => {
  const bytes = new Uint8Array([10, 20, 30, 40, 50]);
  const sourceBackend = createMemoryBackend({
    initial: [["img-1", new Blob([bytes], { type: "image/webp" })]],
  });
  const sourceStore = createAttachmentStore({ backend: sourceBackend });
  const data = fixture();
  data[0].todos[0].attachments = [
    {
      id: "img-1",
      type: "image/webp",
      width: 600,
      height: 400,
      size: 5,
      name: "snap.webp",
      createdAt: "2026-10-24T10:00:00.000Z",
    },
  ];
  setup(data, { attachments: sourceStore, prepareImage: stubPrepareImage });

  // Capture exported JSON via URL.createObjectURL
  let exportedBlob = null;
  dom.window.HTMLAnchorElement.prototype.click = function () {};
  window.URL.createObjectURL = (blob) => {
    exportedBlob = blob;
    return "blob:export-1";
  };
  window.URL.revokeObjectURL = () => {};
  click('#desktop-sidebar [data-action="settings"]');
  click('[data-action="export"]');
  await flush(8);
  assert.ok(exportedBlob);
  const exportedText = await exportedBlob.text();
  const parsedExport = JSON.parse(exportedText);
  assert.equal(parsedExport.version, 2);
  assert.equal(parsedExport.files["img-1"].data, encodeBase64(bytes));
  app.destroy();

  // Import into a fresh profile restores tasks and viewable image blob
  const targetBackend = createMemoryBackend();
  const targetStore = createAttachmentStore({ backend: targetBackend });
  setup([], { attachments: targetStore, prepareImage: stubPrepareImage });
  installUrlSpy();
  click('#desktop-sidebar [data-action="settings"]');

  const choose = async (text) => {
    Object.defineProperty($("#import-file"), "files", {
      configurable: true,
      value: [{ size: text.length, text: async () => text }],
    });
    $("#import-file").dispatchEvent(
      new window.Event("change", { bubbles: true }),
    );
    await flush();
  };

  // Corrupt base64 rejected without changing existing ledger
  const corrupt = JSON.stringify({
    ...parsedExport,
    files: { "img-1": { type: "image/webp", data: "not!base64!!" } },
  });
  await choose(corrupt);
  assert.match($("#data-error").textContent, /corrupt/i);
  assert.equal($("#confirm-dialog").open, false);

  // Blob write quota failure aborts import and deletes any blobs written so far
  targetBackend.quotaExceeded = true;
  await choose(exportedText);
  assert.equal($("#confirm-dialog").open, true);
  assert.match($("#confirm-copy").textContent, /1 image/);
  click("#confirm-action");
  await flush();
  assert.equal($("#confirm-dialog").open, true);
  assert.match($("#confirm-error").textContent, /Not enough browser storage/);
  assert.equal(all().length, 0);
  assert.deepEqual(await targetStore.keys(), []);
  click("#confirm-dialog [data-close]");

  // Succeeds when storage has room
  targetBackend.quotaExceeded = false;
  click('#desktop-sidebar [data-action="settings"]');
  await choose(exportedText);
  click("#confirm-action");
  await flush(8);
  assert.equal($("#confirm-dialog").open, false);
  assert.equal(all().length, 1);
  assert.equal(all()[0].attachments[0].id, "img-1");
  const restoredBlob = await targetStore.get("img-1");
  assert.ok(restoredBlob);
  assert.deepEqual([...new Uint8Array(await restoredBlob.arrayBuffer())], [...bytes]);

  // Missing image entry imports as placeholder and counts in summary
  const missingFileBackup = JSON.stringify({
    format: "ledger",
    version: 2,
    exportedAt: "2026-10-24T10:00:00.000Z",
    projects: [
      {
        id: "p-miss",
        name: "Restored",
        todos: [
          {
            id: "t-miss",
            title: "Has missing imgs",
            description: "",
            dueDate: "2026-10-24",
            priority: "medium",
            completed: false,
            createdAt: "2026-10-24T10:00:00.000Z",
            attachments: [
              {
                id: "miss-1",
                type: "image/webp",
                width: 100,
                height: 100,
                size: 10,
                name: "a.webp",
                createdAt: "2026-10-24T10:00:00.000Z",
              },
              {
                id: "miss-2",
                type: "image/webp",
                width: 100,
                height: 100,
                size: 10,
                name: "b.webp",
                createdAt: "2026-10-24T10:00:00.000Z",
              },
            ],
          },
        ],
      },
    ],
    files: {},
  });
  click('#desktop-sidebar [data-action="settings"]');
  await choose(missingFileBackup);
  assert.match($("#confirm-copy").textContent, /2 images missing from this backup/);
  click("#confirm-action");
  await flush();
  assert.equal(all()[0].id, "t-miss");
  click('#tasks [data-action="notes"]');
  await flush();
  assert.match($("#tasks .task-thumbs").textContent, /Image not on this device/);
});

function installFailOnCallNetworkStubs() {
  let calls = 0;
  const originalGlobals = {
    fetch: globalThis.fetch,
    XMLHttpRequest: globalThis.XMLHttpRequest,
    WebSocket: globalThis.WebSocket,
    EventSource: globalThis.EventSource,
  };
  const fail = (api) => () => {
    calls += 1;
    throw new Error(`Unexpected network call via ${api}`);
  };
  class FailXhr {
    constructor() {
      fail("XMLHttpRequest")();
    }
  }
  class FailWebSocket {
    constructor() {
      fail("WebSocket")();
    }
  }
  class FailEventSource {
    constructor() {
      fail("EventSource")();
    }
  }

  globalThis.fetch = fail("globalThis.fetch");
  globalThis.XMLHttpRequest = FailXhr;
  globalThis.WebSocket = FailWebSocket;
  globalThis.EventSource = FailEventSource;

  return {
    get calls() {
      return calls;
    },
    attachWindow(win) {
      win.fetch = fail("window.fetch");
      win.XMLHttpRequest = FailXhr;
      win.WebSocket = FailWebSocket;
      win.EventSource = FailEventSource;
      Object.defineProperty(win.navigator, "sendBeacon", {
        configurable: true,
        value: fail("navigator.sendBeacon"),
      });
    },
    restore() {
      Object.assign(globalThis, originalGlobals);
    },
  };
}

function getSyncSections() {
  return [...document.querySelectorAll("#settings-dialog .settings-section")].filter(
    (section) => section.querySelector("h3")?.textContent === "Sync",
  );
}

test("F005a Settings Sync section reflects unconfigured and configured states with zero network calls", () => {
  const network = installFailOnCallNetworkStubs();
  try {
    // Unconfigured build (default syncConfig() returns null in Node)
    setup(fixture(), { beforeMount: (win) => network.attachWindow(win) });
    assert.equal(network.calls, 0);

    click('#desktop-sidebar [data-action="settings"]');
    assert.equal($("#settings-dialog").open, true);
    let sections = getSyncSections();
    assert.equal(sections.length, 1);
    let heading = sections[0].querySelector("h3");
    assert.equal(heading.textContent, "Sync");
    assert.equal(sections[0].getAttribute("aria-labelledby"), heading.id);
    assert.equal(
      sections[0].querySelector("p").textContent,
      "Sync isn't set up in this build.",
    );
    assert.equal(sections[0].querySelector("button, input, form, .status-dot"), null);

    // Close and reopen via mobile navigation drawer -> still one section
    click("#settings-dialog [data-close]");
    assert.equal($("#settings-dialog").open, false);
    click('[data-action="navigation"]');
    click('#mobile-sidebar [data-action="settings"]');
    assert.equal($("#settings-dialog").open, true);
    sections = getSyncSections();
    assert.equal(sections.length, 1);
    assert.equal(
      sections[0].querySelector("p").textContent,
      "Sync isn't set up in this build.",
    );

    // Local controls remain working in unconfigured state
    click('#theme input[value="pink"]');
    assert.equal(document.documentElement.dataset.theme, "pink");
    click("#settings-dialog [data-close]");
    input("#capture-title", "Local task unconfigured");
    submit("#capture-form");
    assert.equal(all().length, 2);
    click("#undo");
    assert.equal(all().length, 1);
    assert.equal(network.calls, 0);

    // Configured build with synthetic pair
    app.destroy();
    dom.window.close();
    setup(fixture(), {
      beforeMount: (win) => network.attachWindow(win),
      syncConfig: {
        url: "https://demo-project.supabase.test",
        anonKey: "sb_publishable_synthetic_fixture",
      },
    });
    assert.equal(network.calls, 0);

    click('#desktop-sidebar [data-action="settings"]');
    assert.equal($("#settings-dialog").open, true);
    sections = getSyncSections();
    assert.equal(sections.length, 1);
    heading = sections[0].querySelector("h3");
    assert.equal(heading.textContent, "Sync");
    assert.equal(sections[0].getAttribute("aria-labelledby"), heading.id);
    assert.equal(
      sections[0].querySelector("p").textContent,
      "Sign-in will be available in a future update.",
    );
    assert.equal(sections[0].querySelector("button, input, form, .status-dot"), null);

    // Close and reopen -> still one section with configured copy
    click("#settings-dialog [data-close]");
    assert.equal($("#settings-dialog").open, false);
    click('#desktop-sidebar [data-action="settings"]');
    assert.equal($("#settings-dialog").open, true);
    sections = getSyncSections();
    assert.equal(sections.length, 1);
    assert.equal(
      sections[0].querySelector("p").textContent,
      "Sign-in will be available in a future update.",
    );

    // Local controls remain working in configured state
    click('#theme input[value="dark"]');
    assert.equal(document.documentElement.dataset.theme, "dark");
    click("#settings-dialog [data-close]");
    input("#capture-title", "Local task configured");
    submit("#capture-form");
    assert.equal(all().length, 2);
    assert.match(window.localStorage.getItem("todo-projects"), /Local task configured/);
    click("#undo");
    assert.equal(all().length, 1);
    assert.equal(network.calls, 0);
  } finally {
    network.restore();
  }
});

test("F005b signed-out mountApp keeps zero sync keys or active sync paths", () => {
  setup(fixture());
  assert.equal(app.sync, null);
  input("#capture-title", "Signed out task");
  submit("#capture-form");
  assert.equal(window.localStorage.getItem("ledger-sync-outbox"), null);
  assert.equal(window.localStorage.getItem("ledger-sync-applied"), null);
  assert.equal(window.localStorage.getItem("ledger-sync-ledger-hash"), null);
  assert.equal(window.localStorage.getItem("ledger-sync-status"), null);
});

test("F005b cross-tab verified sync refresh updates clean follower and protects dirty tabs", async () => {
  const { APPLIED_KEY, hashLedgerText } = await import("../src/sync.js");
  setup(fixture(), { sync: true });
  assert.ok(app.sync);

  // Clean follower receives verified sync write -> updates view with no conflict banner
  const nextLedger = [
    {
      id: "p2",
      name: "Home",
      todos: [
        {
          id: "t-remote",
          title: "Synced from leader",
          description: "",
          dueDate: "2026-10-24",
          priority: "high",
          completed: false,
          createdAt: "2026-10-24T10:00:00.000Z",
          attachments: [],
        },
      ],
    },
  ];
  const serialized = JSON.stringify(nextLedger);
  window.localStorage.setItem(
    APPLIED_KEY,
    JSON.stringify({ hash: hashLedgerText(serialized), owner: null }),
  );
  window.localStorage.setItem("todo-projects", serialized);
  window.dispatchEvent(
    new window.StorageEvent("storage", {
      key: "todo-projects",
      newValue: serialized,
    }),
  );
  assert.equal($("#storage-warning").hidden, true);
  assert.equal(app.store.projects.length, 1);
  assert.equal(app.store.projects[0].id, "p2");
  assert.match($("#tasks").textContent, /Synced from leader/);

  // Dirty capture draft receives verified sync write -> preserves draft & blocks submit
  input("#capture-title", "Unsaved draft");
  const nextLedger2 = [
    {
      id: "p2",
      name: "Home",
      todos: [
        {
          id: "t-remote-2",
          title: "Another sync update",
          description: "",
          dueDate: "2026-10-24",
          priority: "medium",
          completed: false,
          createdAt: "2026-10-24T10:05:00.000Z",
          attachments: [],
        },
      ],
    },
  ];
  const serialized2 = JSON.stringify(nextLedger2);
  window.localStorage.setItem(
    APPLIED_KEY,
    JSON.stringify({ hash: hashLedgerText(serialized2), owner: null }),
  );
  window.localStorage.setItem("todo-projects", serialized2);
  window.dispatchEvent(
    new window.StorageEvent("storage", {
      key: "todo-projects",
      newValue: serialized2,
    }),
  );
  assert.equal($("#storage-warning").hidden, false);
  assert.equal($("#capture-title").value, "Unsaved draft");
  assert.equal(app.store.projects[0].todos[0].id, "t-remote");
  submit("#capture-form");
  assert.equal(app.store.projects[0].todos.length, 1);
});

test("F005b import remaps colliding attachment ID with different same-size bytes and preserves Undo image", async () => {
  const originalBytes = new Uint8Array([1, 2, 3, 4, 5]);
  const replacementBytes = new Uint8Array([9, 8, 7, 6, 5]);
  const backend = createMemoryBackend({
    initial: [["img-dup", new Blob([originalBytes], { type: "image/webp" })]],
  });
  const attachments = createAttachmentStore({ backend });
  const initialData = fixture();
  initialData[0].todos[0].attachments = [
    {
      id: "img-dup",
      type: "image/webp",
      width: 100,
      height: 100,
      size: 5,
      name: "orig.webp",
      createdAt: "2026-10-24T10:00:00.000Z",
    },
  ];
  setup(initialData, { attachments, prepareImage: stubPrepareImage });
  click('#desktop-sidebar [data-action="settings"]');

  const importedData = [
    {
      id: "p-imp",
      name: "Imported",
      todos: [
        {
          id: "t-imp",
          title: "Replaced",
          description: "",
          dueDate: "2026-10-24",
          priority: "medium",
          completed: false,
          createdAt: "2026-10-24T10:00:00.000Z",
          attachments: [
            {
              id: "img-dup",
              type: "image/webp",
              width: 100,
              height: 100,
              size: 5,
              name: "new.webp",
              createdAt: "2026-10-24T10:01:00.000Z",
            },
          ],
        },
      ],
    },
  ];
  const backupJson = exportBackup(importedData, {
    "img-dup": { type: "image/webp", data: encodeBase64(replacementBytes) },
  });
  Object.defineProperty($("#import-file"), "files", {
    configurable: true,
    value: [{ size: backupJson.length, text: async () => backupJson }],
  });
  $("#import-file").dispatchEvent(new window.Event("change", { bubbles: true }));
  await flush(6);
  click("#confirm-action");
  await flush(8);

  const importedAttId = all()[0].attachments[0].id;
  assert.notEqual(importedAttId, "img-dup");
  const newBlob = await attachments.get(importedAttId);
  assert.deepEqual([...new Uint8Array(await newBlob.arrayBuffer())], [...replacementBytes]);
  // Original bytes stay intact and Undo restores the original task referencing img-dup
  const oldBlob = await attachments.get("img-dup");
  assert.deepEqual([...new Uint8Array(await oldBlob.arrayBuffer())], [...originalBytes]);
  click("#undo");
  assert.equal(all()[0].attachments[0].id, "img-dup");
});

test("B-O-01: delete during scan, then Undo keeps the image (mounted signed out and signed in)", async () => {
  const oldIso = new Date(fixed.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const imgBytes = new Uint8Array([1, 2, 3, 4]);

  for (const mode of ["signed-out", "signed-in"]) {
    const backend = createMemoryBackend({
      initial: [
        ["img-scan", new Blob([imgBytes], { type: "image/webp" }), oldIso],
        ["orphan-old", new Blob([new Uint8Array([9])], { type: "image/webp" }), oldIso],
      ],
    });
    const baseStore = createAttachmentStore({ backend });
    let releaseEntries;
    let entriesStarted;
    const startedP = new Promise((r) => {
      entriesStarted = r;
    });
    const pausedP = new Promise((r) => {
      releaseEntries = r;
    });
    const slowAttachments = {
      ...baseStore,
      async entries() {
        const list = await baseStore.entries();
        entriesStarted();
        await pausedP;
        return list;
      },
    };

    const data = fixture();
    data[0].todos[0].attachments = [
      {
        id: "img-scan",
        type: "image/webp",
        width: 100,
        height: 100,
        size: 4,
        name: "scan.webp",
        createdAt: oldIso,
      },
    ];

    let server = null;
    if (mode === "signed-in") {
      const { createMemoryServer } = await import("../src/sync-remote-memory.js");
      server = createMemoryServer();
      const fakeScheduler = {
        now: () => fixed.getTime(),
        setTimeout: () => 1,
        clearTimeout: () => {},
        isOnline: () => true,
        isVisible: () => true,
        on: () => () => {},
      };
      setup(data, {
        attachments: slowAttachments,
        prepareImage: stubPrepareImage,
        sync: { scheduler: fakeScheduler, locks: null },
      });
      await app.sync.start({ userId: "user-a", remote: server.connect("user-a") });
    } else {
      setup(data, {
        attachments: slowAttachments,
        prepareImage: stubPrepareImage,
      });
      assert.equal(app.sync, null);
    }

    await startedP;
    // Delete task while startup GC scan is paused mid-flight
    click("#tasks .task-title");
    click("#delete-task");
    assert.equal(all().length, 0);

    // Resume GC and let it finish
    releaseEntries();
    await app.startupReady;

    // Eligible orphan was deleted, but img-scan survived for Undo!
    assert.equal(await baseStore.get("orphan-old"), null);
    assert.ok(await baseStore.get("img-scan"));

    // Undo restores task and image bytes are still present
    click("#undo");
    assert.equal(all().length, 1);
    assert.equal(all()[0].attachments[0].id, "img-scan");
    const restored = await baseStore.get("img-scan");
    assert.ok(restored);
    assert.deepEqual([...new Uint8Array(await restored.arrayBuffer())], [...imgBytes]);

    app.destroy();
    dom.window.close();
  }
});

test("B-O-02: mountApp without sync preserves linked outbox owner and next engine start picks up edits", async () => {
  const { OUTBOX_KEY, readOutbox } = await import("../src/sync.js");
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");
  const server = createMemoryServer();

  const backing = new Map([["todo-projects", JSON.stringify(fixture())]]);
  const sharedStorage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => backing.set(k, String(v)),
    removeItem: (k) => backing.delete(k),
  };
  const makeFakeScheduler = () => ({
    now: () => fixed.getTime(),
    setTimeout: () => 1,
    clearTimeout: () => {},
    isOnline: () => true,
    isVisible: () => true,
    on: () => () => {},
  });

  // First mount with sync: link account and sync initial fixture
  setup(undefined, {
    storage: sharedStorage,
    sync: { scheduler: makeFakeScheduler(), locks: null },
  });
  await app.sync.start({ userId: "user-a", remote: server.connect("user-a") });
  assert.equal(readOutbox(sharedStorage).outbox.owner, "user-a");
  assert.equal(readOutbox(sharedStorage).outbox.entries.length, 0);
  app.destroy();
  dom.window.close();

  // Mount without sync (sync: null): keep local behavior and do NOT lose linked owner!
  setup(undefined, { storage: sharedStorage });
  assert.equal(app.sync, null);
  input("#capture-title", "Added while sync disabled");
  submit("#capture-form");
  assert.equal(all().length, 2);
  assert.equal(readOutbox(sharedStorage).outbox.owner, "user-a");
  assert.equal(readOutbox(sharedStorage).outbox.entries.length, 0);
  app.destroy();
  dom.window.close();

  // Next mount with sync: start picks up unqueued local task and pushes it to server
  setup(undefined, {
    storage: sharedStorage,
    sync: { scheduler: makeFakeScheduler(), locks: null },
  });
  await app.sync.start({ userId: "user-a", remote: server.connect("user-a") });
  await app.sync.whenIdle();
  const titles = all().map((t) => t.title);
  assert.ok(titles.includes("Added while sync disabled"));
  assert.ok(
    server
      .inspect("user-a")
      .tasks.some((t) => t.title === "Added while sync disabled" && !t.deleted),
  );
  assert.equal(sharedStorage.getItem(OUTBOX_KEY) !== null, true);
});

test("B-O-06: mounted app handles outbox storage events once via single listener path", async () => {
  const { OUTBOX_KEY, createBrowserScheduler, readOutbox } = await import(
    "../src/sync.js"
  );
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");
  const server = createMemoryServer();

  let outboxReads = 0;
  let counting = false;
  const backing = new Map([["todo-projects", JSON.stringify(fixture())]]);
  const spyStorage = {
    getItem(key) {
      if (counting && key === OUTBOX_KEY) outboxReads += 1;
      return backing.has(key) ? backing.get(key) : null;
    },
    setItem(key, value) {
      backing.set(key, String(value));
    },
    removeItem(key) {
      backing.delete(key);
    },
  };

  setup(undefined, {
    storage: spyStorage,
    sync: {
      locks: null,
      scheduler: {
        now: () => fixed.getTime(),
        setTimeout: () => 1,
        clearTimeout: () => {},
        isOnline: () => true,
        isVisible: () => true,
        on(event, fn) {
          return createBrowserScheduler({
            win: dom.window,
            doc: dom.window.document,
            nav: dom.window.navigator,
          }).on(event, fn);
        },
      },
    },
  });
  await app.sync.start({ userId: "user-a", remote: server.connect("user-a") });

  const outbox = readOutbox(spyStorage).outbox;
  outbox.entries.push({ table: "tasks", id: "t-other-tab", rev: "r-other" });
  const serialized = JSON.stringify(outbox);
  spyStorage.setItem(OUTBOX_KEY, serialized);

  counting = true;
  window.dispatchEvent(
    new window.StorageEvent("storage", {
      key: OUTBOX_KEY,
      newValue: serialized,
    }),
  );
  counting = false;

  // Single listener path: handleStorageEvent reads OUTBOX_KEY exactly once per window storage event!
  assert.equal(outboxReads, 1);
});

test("R2-B-05 (M1b): task deleted after startup before GC first scan keeps image on Undo (signed out and signed in)", async () => {
  const oldIso = new Date(fixed.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const imgBytes = new Uint8Array([11, 22, 33, 44]);

  for (const mode of ["signed-out", "signed-in"]) {
    const backend = createMemoryBackend({
      initial: [
        ["img-undo-isolated", new Blob([imgBytes], { type: "image/webp" }), oldIso],
        ["orphan-old", new Blob([new Uint8Array([9])], { type: "image/webp" }), oldIso],
      ],
    });
    const baseStore = createAttachmentStore({ backend });

    // Pause the VERY FIRST checkAvailable() call in mountApp's startupReady so
    // garbageCollectAttachments() has NOT been called or snapshotted initialReferenced yet!
    let releaseStartupGc;
    let checkStarted;
    let firstCheck = true;
    const checkStartedP = new Promise((r) => {
      checkStarted = r;
    });
    const gateP = new Promise((r) => {
      releaseStartupGc = r;
    });
    const gatedAttachments = {
      ...baseStore,
      async checkAvailable() {
        if (firstCheck) {
          firstCheck = false;
          checkStarted();
          await gateP;
        }
        return baseStore.checkAvailable();
      },
    };

    const data = fixture();
    data[0].todos[0].attachments = [
      {
        id: "img-undo-isolated",
        type: "image/webp",
        width: 100,
        height: 100,
        size: 4,
        name: "undo.webp",
        createdAt: oldIso,
      },
    ];

    if (mode === "signed-in") {
      const { createMemoryServer } = await import("../src/sync-remote-memory.js");
      const { readOutbox } = await import("../src/sync.js");
      const server = createMemoryServer();
      const fakeScheduler = {
        now: () => fixed.getTime(),
        setTimeout: () => 1,
        clearTimeout: () => {},
        isOnline: () => true,
        isVisible: () => true,
        on: () => () => {},
      };
      setup(data, {
        attachments: gatedAttachments,
        prepareImage: stubPrepareImage,
        sync: { scheduler: fakeScheduler, locks: null },
      });
      await checkStartedP;
      await app.sync.start({ userId: "user-a", remote: server.connect("user-a") });
      await app.sync.whenIdle();

      // Delete the task AND sync the delete BEFORE GC even starts its first scan!
      // Now store.projects is empty AND outbox is empty (tombstone already acked);
      // ONLY store.undoProjects protects img-undo-isolated!
      click("#tasks .task-title");
      click("#delete-task");
      assert.equal(all().length, 0);
      await app.sync.syncNow();
      await app.sync.whenIdle();
      assert.equal(readOutbox(window.localStorage).outbox.entries.length, 0);
      assert.equal(readOutbox(window.localStorage).outbox.pendingUploads.length, 0);
      assert.equal(app.store.undoAvailable, true);
    } else {
      setup(data, {
        attachments: gatedAttachments,
        prepareImage: stubPrepareImage,
      });
      assert.equal(app.sync, null);
      await checkStartedP;

      // Delete the task BEFORE GC starts its first scan:
      // store.projects has no references, outbox is null; ONLY store.undoProjects protects img-undo-isolated!
      click("#tasks .task-title");
      click("#delete-task");
      assert.equal(all().length, 0);
      assert.equal(app.store.undoAvailable, true);
    }

    // Now allow startup GC to start and run its first scan!
    releaseStartupGc();
    await app.startupReady;

    // Eligible orphan was collected, while Undo-snapshot-protected image survived!
    assert.equal(await baseStore.get("orphan-old"), null);
    assert.ok(await baseStore.get("img-undo-isolated"));

    // Undo restores the task and its image bytes remain intact
    click("#undo");
    assert.equal(all().length, 1);
    assert.equal(all()[0].attachments[0].id, "img-undo-isolated");
    const restored = await baseStore.get("img-undo-isolated");
    assert.ok(restored);
    assert.deepEqual([...new Uint8Array(await restored.arrayBuffer())], [...imgBytes]);

    app.destroy();
    dom.window.close();
  }
});

// ============================================================================
// F005c: Settings Sync states, header indicator, merge/switch dialogs, images
// ============================================================================

function createF005cFakeScheduler(startMs = fixed.getTime()) {
  let currentMs = startMs;
  let online = true;
  let nextId = 1;
  const timers = new Map();
  const listeners = new Map();
  return {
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
    advanceMs(ms) {
      currentMs += ms;
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.runAt <= currentMs) {
          timers.delete(id);
          entry.fn();
        }
      }
    },
  };
}

function createFakeAuthHarness({
  server,
  initialUser = null,
  initialError = null,
  signInResult = { ok: true, message: "Check your email on this device and open the link." },
} = {}) {
  let user = initialUser;
  let err = initialError;
  let engine = null;
  let activeRemote = null;
  const listeners = new Set();
  const calls = [];
  const notify = () => {
    for (const cb of [...listeners]) cb({ user: user ? { ...user } : null, error: err });
  };
  return {
    calls,
    getRemote: () => activeRemote,
    auth: {
      hasConfig: true,
      attachEngine(eng) {
        engine = eng;
        if (user && engine) {
          activeRemote = server.connect(user.id);
          return engine.start({ userId: user.id, remote: activeRemote });
        }
        return Promise.resolve();
      },
      getUser: () => (user ? { ...user } : null),
      getError: () => err,
      clearError() {
        err = null;
      },
      onChange(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      async signIn(email) {
        calls.push({ method: "signIn", email });
        return typeof signInResult === "function" ? signInResult(email) : signInResult;
      },
      async signOut() {
        calls.push({ method: "signOut", scope: "local" });
        user = null;
        activeRemote = null;
        engine?.stop();
        notify();
        return { ok: true };
      },
      async signOutAndRemoveData() {
        calls.push({ method: "signOutAndRemoveData" });
        if (engine) {
          const res = await engine.signOutAndClearLocalData();
          if (res.deferred) {
            return { cleared: false, deferred: true, error: "Close the open editor first." };
          }
          if (!res.cleared) {
            return { cleared: false, deferred: false, error: "Could not remove device data." };
          }
        }
        user = null;
        activeRemote = null;
        notify();
        return { cleared: true, deferred: false };
      },
      destroy() {
        listeners.clear();
      },
    },
    async emitSignIn(nextUser) {
      user = nextUser;
      err = null;
      if (engine) {
        activeRemote = server.connect(nextUser.id);
        await engine.start({ userId: nextUser.id, remote: activeRemote });
        await engine.whenIdle();
      }
      notify();
    },
    emitError(message) {
      err = message;
      notify();
    },
  };
}

test("F005c Settings Sync states (unconfigured, signed out + 30s cooldown, signed in, error) and zero network when signed out", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");
  const { createAuthController } = await import("../src/auth.js");
  const { SyncError } = await import("../src/sync.js");
  const network = installFailOnCallNetworkStubs();

  try {
    // 1. Unconfigured build: unchanged copy, hidden indicator, zero network
    setup(fixture(), { beforeMount: (win) => network.attachWindow(win) });
    assert.equal($("#sync-indicator").hidden, true);
    click('#desktop-sidebar [data-action="settings"]');
    assert.equal($("#sync-status").textContent, "Sync isn't set up in this build.");
    assert.equal($("#sync-controls").hidden, true);
    assert.equal(network.calls, 0);
    app.destroy();
    dom.window.close();

    // 2. Configured signed-out with real createAuthController: zero network, loadSupabase NOT called
    let loadSupabaseCalls = 0;
    let fakeNowMs = fixed.getTime();
    let scheduledCooldown = null;
    const realAuth = createAuthController({
      config: { url: "https://example.supabase.test", anonKey: "sb_publishable_synthetic01" },
      loadSupabase: async () => {
        loadSupabaseCalls += 1;
        return {
          createClient: () => ({
            auth: {
              initializePromise: Promise.resolve({ error: null }),
              getSession: async () => ({ data: { session: null }, error: null }),
              onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
              signInWithOtp: async () => ({ data: {}, error: null }),
              signOut: async () => ({ error: null }),
            },
          }),
        };
      },
    });
    setup(fixture(), {
      beforeMount: (win) => network.attachWindow(win),
      syncConfig: { url: "https://example.supabase.test", anonKey: "sb_publishable_synthetic01" },
      auth: realAuth,
      now: () => new Date(fakeNowMs),
      setTimeout: (fn, ms) => {
        scheduledCooldown = { fn, ms };
        return 42;
      },
      clearTimeout: () => {
        scheduledCooldown = null;
      },
    });
    await app.authReady;
    assert.equal(loadSupabaseCalls, 0);
    assert.equal(network.calls, 0);
    assert.equal($("#sync-indicator").hidden, true);

    click('#desktop-sidebar [data-action="settings"]');
    assert.equal($("#sync-email").type, "email");
    assert.equal($("#sync-email").autocomplete, "email");
    assert.equal($("#sync-signin-submit").textContent, "Email me a sign-in link");
    assert.equal(loadSupabaseCalls, 0);
    assert.equal(network.calls, 0);

    // Submitting email sends link, shows PKCE copy, disables button for 30 s
    input("#sync-email", "hans@example.com");
    submit("#sync-signin-form");
    await flush();
    assert.equal(loadSupabaseCalls, 1);
    assert.equal(
      $("#sync-form-status").textContent,
      "Check your email on this device and open the link.",
    );
    assert.equal($("#sync-signin-submit").disabled, true);
    assert.equal(scheduledCooldown?.ms, 30_000);

    // After 30 s cooldown expires, button re-enables
    fakeNowMs += 30_000;
    scheduledCooldown.fn();
    assert.equal($("#sync-signin-submit").disabled, false);

    app.destroy();
    dom.window.close();

    // 3. Signed in, relative time refresh, Error + Try again, and both sign-out paths
    const server = createMemoryServer();
    const sched = createF005cFakeScheduler(fakeNowMs);
    let displayOffsetMs = 0;
    const harness = createFakeAuthHarness({
      server,
      initialError: "That sign-in link expired or was opened in another browser. Send a new one.",
    });

    setup(fixture(), {
      sync: { scheduler: sched, locks: null },
      auth: harness.auth,
      now: () => new Date(sched.now() + displayOffsetMs),
    });
    const urls = installUrlSpy();

    // Failed ?code= error is visible in Settings while signed out
    click('#desktop-sidebar [data-action="settings"]');
    assert.equal(
      $("#sync-form-error").textContent,
      "That sign-in link expired or was opened in another browser. Send a new one.",
    );
    click("#settings-dialog [data-close]");

    await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
    await flush();

    // Advance clock 2 minutes and open Settings -> relative "Last synced 2 min ago"
    displayOffsetMs = 2 * 60_000;
    click('#desktop-sidebar [data-action="settings"]');
    assert.equal($("#sync-status").textContent, "Synced as h…@example.com");
    assert.equal($("#sync-last-synced").textContent, "Last synced 2 min ago");
    displayOffsetMs = 0;
    assert.equal($("#sync-now").textContent, "Sync now");
    assert.equal($("#sync-signout").textContent, "Sign out");
    assert.equal(
      $("#sync-signout-remove").textContent,
      "Sign out and remove data from this device",
    );
    // Plain copy check: no jargon
    const settingsText = $("#settings-dialog").textContent;
    assert.doesNotMatch(settingsText, /sync engine|\bRLS\b|\boutbox\b/i);

    // Error state shows engine reason + Try again, and Try again recovers
    harness.getRemote().failNext("pullSince", new SyncError("transient", "Sync temporarily unavailable."));
    click("#sync-now");
    await app.sync.whenIdle();
    await flush();
    assert.equal($("#sync-error-reason").textContent, "Sync temporarily unavailable.");
    assert.equal($("#sync-retry").textContent, "Try again");
    click("#sync-retry");
    await app.sync.whenIdle();
    await flush();
    assert.equal($("#sync-error-reason"), null);
    assert.equal($("#sync-now").textContent, "Sync now");

    // Sign out (keep data) keeps local tasks and hides header indicator
    click("#sync-signout");
    await flush();
    assert.equal(all().length, 1);
    assert.equal($("#sync-indicator").hidden, true);
    assert.equal($("#sync-signin-submit").textContent, "Email me a sign-in link");

    // Sign back in and test "Sign out and remove data from this device" (backup + dirty deferral + clear)
    await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
    await flush();
    click('#desktop-sidebar [data-action="settings"]');
    click("#sync-signout-remove");
    assert.equal($("#sync-dialog").open, true);
    assert.equal($("#sync-signout-backup").textContent, "Download backup");

    // Backup download inside sign-out-remove dialog
    const createdBefore = urls.created.length;
    const spy2 = installUrlSpy();
    click("#sync-signout-backup");
    await flush();
    assert.ok(spy2.created.length >= 1 || urls.created.length >= createdBefore);
    assert.match($("#sync-dialog-status").textContent, /Backup downloaded/);

    // Dirty capture draft defers removal with "Close the open editor first."
    input("#capture-title", "Unsaved task");
    click("#sync-signout-confirm");
    await flush();
    assert.equal($("#sync-dialog-error").textContent, "Close the open editor first.");
    assert.ok(harness.auth.getUser());
    assert.equal(all().length, 1);

    // Clear draft -> removal succeeds and signs out locally
    input("#capture-title", "");
    click("#sync-signout-confirm");
    await flush();
    assert.equal($("#sync-dialog").open, false);
    assert.equal(harness.auth.getUser(), null);
    assert.equal($("#sync-indicator").hidden, true);
    assert.equal(all().length, 0);
  } finally {
    network.restore();
  }
});

test("F005c header indicator reflects all five states with aria-label, aria-live, themes, and opens Settings", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");
  const { SyncError } = await import("../src/sync.js");

  const server = createMemoryServer();
  const sched = createF005cFakeScheduler();
  const harness = createFakeAuthHarness({ server });

  // Pre-seed server so device + account both have data -> triggers Needs your choice first
  server.injectRow("user-a", "projects", {
    id: "p-account",
    name: "Account",
    position: 0,
    deleted: false,
  });

  setup(fixture(), {
    sync: { scheduler: sched, locks: null },
    auth: harness.auth,
    now: () => new Date(sched.now()),
  });

  // Signed out: hidden
  assert.equal($("#sync-indicator").hidden, true);

  // Sign in -> merge needed -> indicator shows "Needs your choice"
  await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
  await flush();
  assert.equal($("#sync-indicator").hidden, false);
  assert.equal($("#sync-indicator").dataset.syncState, "choice");
  assert.equal($("#sync-indicator").getAttribute("aria-label"), "Needs your choice");
  assert.equal($("#sync-indicator-label").textContent, "Needs your choice");
  assert.equal($("#sync-indicator-label").getAttribute("aria-live"), "polite");

  // Dismiss merge with Not now -> stays "Needs your choice"
  click("#sync-merge-cancel");
  assert.equal($("#sync-dialog").open, false);
  assert.equal($("#sync-indicator").getAttribute("aria-label"), "Needs your choice");

  // Clicking indicator opens Settings, where "Choose how to sync" reopens merge dialog
  click("#sync-indicator");
  assert.equal($("#settings-dialog").open, true);
  click("#sync-open-choice");
  assert.equal($("#sync-dialog").open, true);
  click("#sync-merge-combine");
  await flush();
  await app.sync.whenIdle();
  await flush();

  // Synced state
  assert.equal($("#sync-indicator").dataset.syncState, "synced");
  assert.equal($("#sync-indicator").getAttribute("aria-label"), "Synced");

  // Syncing… state (pause pushRows mid-flight)
  const gate = harness.getRemote().pauseNext("pushRows");
  input("#capture-title", "Pausing sync");
  submit("#capture-form");
  sched.advanceMs(1100);
  await gate.started;
  assert.equal($("#sync-indicator").dataset.syncState, "syncing");
  assert.equal($("#sync-indicator").getAttribute("aria-label"), "Syncing…");
  gate.release();
  await app.sync.whenIdle();
  await flush();

  // Offline · N waiting state
  sched.setOnline(false);
  harness.getRemote().disconnect();
  input("#capture-title", "Queued offline");
  submit("#capture-form");
  assert.equal($("#sync-indicator").dataset.syncState, "offline");
  assert.equal($("#sync-indicator").getAttribute("aria-label"), "Offline · 1 waiting");

  // Error · reason state
  harness.getRemote().reconnect();
  harness.getRemote().failNext("pushRows", new SyncError("quota", "Cloud storage limit reached."));
  sched.setOnline(true);
  await flush();
  await app.sync.whenIdle();
  await flush();
  assert.equal($("#sync-indicator").dataset.syncState, "error");
  assert.equal(
    $("#sync-indicator").getAttribute("aria-label"),
    "Error · Cloud storage limit reached.",
  );

  // Works across Light, Dark, and Pink themes
  click("#sync-indicator");
  assert.equal($("#settings-dialog").open, true);
  for (const themeName of ["light", "dark", "pink"]) {
    click(`#theme input[value="${themeName}"]`);
    assert.equal(document.documentElement.dataset.theme, themeName);
    assert.equal($("#sync-indicator").hidden, false);
  }
});

test("F005c first-sign-in merge dialog: combine with collisions, use-account with backup then confirm, and cancel", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");

  // Part A: Combine both keeps collisions as copies
  {
    const server = createMemoryServer();
    server.injectRow("user-a", "projects", {
      id: "p1",
      name: "Work on Account",
      position: 0,
      deleted: false,
    });
    server.injectRow("user-a", "tasks", {
      id: "t1",
      project_id: "p1",
      title: "Account version",
      description: "",
      due_date: "2026-10-24",
      priority: "high",
      completed: false,
      created_at: "2026-10-24T10:00:00.000Z",
      attachments: [],
      position: 0,
      deleted: false,
    });
    const sched = createF005cFakeScheduler();
    const harness = createFakeAuthHarness({ server });
    setup(fixture(), {
      sync: { scheduler: sched, locks: null },
      auth: harness.auth,
      now: () => new Date(sched.now()),
    });

    await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
    await flush();

    assert.equal($("#sync-dialog").open, true);
    assert.match($("#sync-dialog-body").textContent, /This device and your account both have tasks\./);
    assert.match($("#sync-dialog-body").textContent, /kept as copies/);
    assert.equal($("#sync-merge-combine").textContent, "Combine both");
    assert.equal($("#sync-merge-use-account").textContent, "Use account data on this device");
    assert.equal($("#sync-merge-cancel").textContent, "Not now");

    // Server changes before clicking Combine -> stale result re-renders dialog with updated account count!
    server.injectRow("user-a", "tasks", {
      id: "t-extra-account",
      project_id: "p1",
      title: "Arrived during merge prompt",
      description: "",
      due_date: "2026-10-24",
      priority: "low",
      completed: false,
      created_at: "2026-10-24T10:05:00.000Z",
      attachments: [],
      position: 1,
      deleted: false,
    });
    click("#sync-merge-combine");
    await flush(6);
    assert.equal($("#sync-dialog").open, true);
    assert.match(
      $("#sync-dialog-status").textContent,
      /Data changed while you were deciding\. Review the updated summary\./,
    );
    assert.match($("#sync-dialog-body").textContent, /In your account: 1 project, 2 tasks\./);

    click("#sync-merge-combine");
    await flush();
    await app.sync.whenIdle();
    await flush();

    assert.equal($("#sync-dialog").open, false);
    const titles = all().map((t) => t.title);
    assert.ok(titles.includes("Account version"));
    assert.ok(titles.includes("Arrived during merge prompt"));
    assert.ok(titles.includes("A task"));

    app.destroy();
    dom.window.close();
  }

  // Part B: Use account data on this device shows backup step first, then confirm adopts with zero remote writes
  {
    const server = createMemoryServer();
    server.injectRow("user-a", "projects", {
      id: "p-acc",
      name: "Cloud Only",
      position: 0,
      deleted: false,
    });
    server.injectRow("user-a", "tasks", {
      id: "t-acc",
      project_id: "p-acc",
      title: "Cloud Task",
      description: "",
      due_date: "2026-10-24",
      priority: "low",
      completed: false,
      created_at: "2026-10-24T10:00:00.000Z",
      attachments: [],
      position: 0,
      deleted: false,
    });
    const sched = createF005cFakeScheduler();
    const harness = createFakeAuthHarness({ server });
    setup(fixture(), {
      sync: { scheduler: sched, locks: null },
      auth: harness.auth,
      now: () => new Date(sched.now()),
    });
    const urls = installUrlSpy();

    await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
    await flush();
    assert.equal($("#sync-dialog").open, true);

    click("#sync-merge-use-account");
    assert.equal($("#sync-merge-backup").textContent, "Download a backup of this device");
    assert.ok($("#sync-merge-confirm-account"));

    click("#sync-merge-backup");
    await flush();
    assert.ok(urls.created.length >= 1);
    assert.match($("#sync-dialog-status").textContent, /Backup downloaded/);

    harness.getRemote().clearTrace();
    click("#sync-merge-confirm-account");
    await flush();
    await app.sync.whenIdle();
    await flush();

    assert.equal($("#sync-dialog").open, false);
    assert.deepEqual(
      all().map((t) => t.title),
      ["Cloud Task"],
    );
    assert.equal(
      harness.getRemote().getTrace().filter((e) => e.method === "pushRows").length,
      0,
    );
  }
});

test("F005c account-switch dialog: backup, dirty deferral, Cancel signs out new account, and Use the new account switches", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");
  const server = createMemoryServer();
  server.injectRow("user-b", "projects", {
    id: "pb1",
    name: "User B Project",
    position: 0,
    deleted: false,
  });
  server.injectRow("user-b", "tasks", {
    id: "tb1",
    project_id: "pb1",
    title: "User B Task",
    description: "",
    due_date: "2026-10-24",
    priority: "medium",
    completed: false,
    created_at: "2026-10-24T10:00:00.000Z",
    attachments: [],
    position: 0,
    deleted: false,
  });

  const sched = createF005cFakeScheduler();
  const harness = createFakeAuthHarness({ server });
  setup(fixture(), {
    sync: { scheduler: sched, locks: null },
    auth: harness.auth,
    now: () => new Date(sched.now()),
  });
  const urls = installUrlSpy();

  // First link device to user-a
  await harness.emitSignIn({ id: "user-a", email: "a@example.com" });
  await flush();
  assert.equal(app.sync.getStatus().phase, "synced");

  // Sign out (keep data) and sign in as user-b -> triggers account-switch dialog
  await harness.auth.signOut();
  await harness.emitSignIn({ id: "user-b", email: "b@example.com" });
  await flush();

  assert.equal($("#sync-dialog").open, true);
  assert.match($("#sync-dialog-body").textContent, /This device has data from another account\./);
  assert.equal($("#sync-switch-backup").textContent, "Download backup");
  assert.equal($("#sync-switch-confirm").textContent, "Use the new account");
  assert.equal($("#sync-switch-cancel").textContent, "Cancel");

  // Download backup works
  click("#sync-switch-backup");
  await flush();
  assert.ok(urls.created.length >= 1);
  assert.match($("#sync-dialog-status").textContent, /Backup downloaded/);

  // Dirty draft defers switch with "Close the open editor first."
  input("#capture-title", "Draft blocking switch");
  click("#sync-switch-confirm");
  await flush();
  assert.equal($("#sync-dialog-error").textContent, "Close the open editor first.");
  assert.equal(all()[0].title, "A task");

  // Cancel signs out the new account and preserves user-a's data
  click("#sync-switch-cancel");
  await flush();
  assert.equal($("#sync-dialog").open, false);
  assert.equal(harness.auth.getUser(), null);
  assert.equal(all()[0].title, "A task");

  // Clear draft, sign in as user-b again, and confirm "Use the new account"
  input("#capture-title", "");
  await harness.emitSignIn({ id: "user-b", email: "b@example.com" });
  await flush();
  assert.equal($("#sync-dialog").open, true);
  click("#sync-switch-confirm");
  await flush();
  await app.sync.whenIdle();
  await flush();

  assert.equal($("#sync-dialog").open, false);
  assert.deepEqual(
    all().map((t) => t.title),
    ["User B Task"],
  );
});

test("F005c images download on view with placeholder feedback, coalesce per ID, and handle missing/offline", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");
  const server = createMemoryServer();

  const img1Bytes = new Uint8Array([1, 2, 3, 4]);
  const imgViewerBytes = new Uint8Array([5, 6, 7, 8]);
  const seedRemote = server.connect("user-a");
  await seedRemote.uploadBlob("img-ok", new Blob([img1Bytes], { type: "image/webp" }));
  await seedRemote.uploadBlob("img-viewer", new Blob([imgViewerBytes], { type: "image/webp" }));
  await seedRemote.pushRows("projects", [
    { user_id: "user-a", id: "p1", name: "Stream", position: 0, deleted: false },
  ]);
  await seedRemote.pushRows("tasks", [
    {
      user_id: "user-a",
      id: "t1",
      project_id: "p1",
      title: "Images task",
      description: "Check pictures",
      due_date: "2026-10-24",
      priority: "high",
      completed: false,
      created_at: "2026-10-24T10:00:00.000Z",
      attachments: [
        {
          id: "img-ok",
          type: "image/webp",
          width: 400,
          height: 300,
          size: img1Bytes.length,
          name: "ok.webp",
          createdAt: "2026-10-24T10:00:00.000Z",
        },
        {
          id: "img-missing",
          type: "image/webp",
          width: 400,
          height: 300,
          size: 4,
          name: "gone.webp",
          createdAt: "2026-10-24T10:00:00.000Z",
        },
        {
          id: "img-viewer",
          type: "image/webp",
          width: 400,
          height: 300,
          size: imgViewerBytes.length,
          name: "viewer.webp",
          createdAt: "2026-10-24T10:00:00.000Z",
        },
      ],
      position: 0,
      deleted: false,
    },
  ]);

  const sched = createF005cFakeScheduler();
  const harness = createFakeAuthHarness({ server });
  const localAtts = createAttachmentStore({ backend: createMemoryBackend() });
  setup(undefined, {
    attachments: localAtts,
    sync: { scheduler: sched, locks: null },
    auth: harness.auth,
    now: () => new Date(sched.now()),
  });
  installUrlSpy();

  await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
  await flush();
  assert.equal(all().length, 1);

  // Pause downloadBlob for img-ok so we can inspect "Downloading image…" placeholder
  const dlGate = harness.getRemote().pauseNext("downloadBlob");
  harness.getRemote().clearTrace();

  // Expand notes -> triggers thumbnail hydration
  click('#tasks [data-action="notes"]');
  await dlGate.started;

  const firstThumb = document.querySelector('#tasks .thumb-button[data-attachment-id="img-ok"]');
  assert.equal(firstThumb.dataset.thumbState, "downloading");
  assert.equal(firstThumb.textContent, "Downloading image…");

  // Opening Focus dialog simultaneously coalesces on the same download request for img-ok
  click('#tasks [data-action="focus"]');
  await flush();
  const dlCallsForOk = harness
    .getRemote()
    .getTrace()
    .filter((e) => e.method === "downloadBlob" && e.id === "img-ok");
  assert.equal(dlCallsForOk.length, 1);

  // Release download -> img-ok loads as <img>, img-missing falls back to "Image not on this device"
  dlGate.release();
  await flush(8);
  assert.equal(firstThumb.dataset.thumbState, "loaded");
  assert.ok(firstThumb.querySelector("img"));

  const missingThumb = document.querySelector('#tasks .thumb-button[data-attachment-id="img-missing"]');
  assert.equal(missingThumb.dataset.thumbState, "missing");
  assert.equal(missingThumb.textContent, "Image not on this device");

  // Close Focus, go offline, delete cached local copy of img-viewer, open viewer -> offline copy
  click("#focus-dialog [data-close]");
  await localAtts.delete("img-viewer");
  sched.setOnline(false);
  harness.getRemote().disconnect();

  const viewerThumb = document.querySelector('#tasks .thumb-button[data-attachment-id="img-viewer"]');
  viewerThumb.click();
  await flush(6);
  assert.equal($("#image-dialog").open, true);
  assert.equal($("#image-dialog-missing").hidden, false);
  assert.equal(
    $("#image-dialog-missing").textContent,
    "Image will download when you're online.",
  );

  // Reconnect and navigate/reopen viewer -> downloads image and displays it
  click("#image-dialog-close");
  harness.getRemote().reconnect();
  sched.setOnline(true);
  await flush();
  const viewerGate = harness.getRemote().pauseNext("downloadBlob");
  viewerThumb.click();
  await viewerGate.started;
  assert.equal($("#image-dialog-missing").hidden, false);
  assert.equal($("#image-dialog-missing").textContent, "Downloading image…");
  viewerGate.release();
  await flush(6);
  assert.equal($("#image-dialog-img").hidden, false);
  assert.equal($("#image-dialog-missing").hidden, true);
});

test("F005c C-O-01: offline INITIAL_SESSION(null) followed by TOKEN_REFRESHED starts engine once and shows signed-in UI", async () => {
  const { createAuthController, AUTH_STORAGE_KEY } = await import("../src/auth.js");
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");

  const server = createMemoryServer();
  const sched = createF005cFakeScheduler();
  const authListeners = [];
  const startedUsers = [];

  const authStorage = new Map([[AUTH_STORAGE_KEY, '{"access_token":"expired"}']]);
  const realAuth = createAuthController({
    config: { url: "https://example.supabase.test", anonKey: "sb_publishable_synthetic01" },
    storage: {
      getItem: (k) => (authStorage.has(k) ? authStorage.get(k) : null),
      setItem: (k, v) => authStorage.set(k, String(v)),
      removeItem: (k) => authStorage.delete(k),
    },
    location: { href: "http://localhost/", origin: "http://localhost", pathname: "/", search: "", hash: "" },
    history: { state: null, replaceState() {} },
    createRemote: ({ userId }) => {
      startedUsers.push(userId);
      return server.connect(userId);
    },
    loadSupabase: async () => ({
      createClient: () => ({
        auth: {
          initializePromise: Promise.resolve({ error: null }),
          getSession: async () => ({ data: { session: null }, error: null }),
          onAuthStateChange(cb) {
            authListeners.push(cb);
            return { data: { subscription: { unsubscribe() {} } } };
          },
          signOut: async () => ({ error: null }),
        },
      }),
    }),
  });

  setup(fixture(), {
    sync: { scheduler: sched, locks: null },
    auth: realAuth,
    now: () => new Date(sched.now()),
  });
  await app.authReady;
  await flush();
  assert.equal(authListeners.length, 1);

  // Offline start: INITIAL_SESSION(null) keeps UI signed out and engine unstarted
  for (const cb of authListeners) cb("INITIAL_SESSION", null);
  await flush();
  assert.equal(startedUsers.length, 0);
  assert.equal($("#sync-indicator").hidden, true);

  // Later token refresh emits TOKEN_REFRESHED(session): engine starts once and UI shows signed in
  const session = { user: { id: "user-offline-refresh", email: "hans@example.com" } };
  for (const cb of authListeners) cb("TOKEN_REFRESHED", session);
  await flush(6);
  await app.sync.whenIdle();
  await flush(6);

  assert.deepEqual(startedUsers, ["user-offline-refresh"]);
  assert.equal($("#sync-indicator").hidden, false);
  assert.equal($("#sync-indicator").dataset.syncState, "synced");

  click('#desktop-sidebar [data-action="settings"]');
  await flush(4);
  assert.equal($("#sync-status").textContent, "Synced as h…@example.com");

  // Second TOKEN_REFRESHED for same user does not restart engine
  for (const cb of authListeners) cb("TOKEN_REFRESHED", session);
  await flush();
  assert.deepEqual(startedUsers, ["user-offline-refresh"]);
});

test("F005c C-O-02: sign-out and remove dialog warns on waiting/outbox changes with Remove anyway and hides account-copy claim", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");
  const { OUTBOX_KEY } = await import("../src/sync.js");

  const server = createMemoryServer();
  const sched = createF005cFakeScheduler();
  const harness = createFakeAuthHarness({ server });

  setup(fixture(), {
    sync: { scheduler: sched, locks: null },
    auth: harness.auth,
    now: () => new Date(sched.now()),
  });

  await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
  await flush();

  // Case 1: Nothing waiting -> claims "Your account copy stays online." and shows standard confirm label
  click('#desktop-sidebar [data-action="settings"]');
  click("#sync-signout-remove");
  assert.equal($("#sync-dialog").open, true);
  assert.match($("#sync-dialog-body").textContent, /Your account copy stays online\./);
  assert.doesNotMatch($("#sync-dialog-body").textContent, /will be lost/);
  assert.equal($("#sync-signout-confirm").textContent, "Remove data and sign out");
  click("#sync-signout-cancel");

  // Case 2a: Offline with 1 waiting edit -> singular warning, no online-copy claim, danger button "Remove anyway"
  sched.setOnline(false);
  harness.getRemote().disconnect();
  input("#capture-title", "Unsynced edit 1");
  submit("#capture-form");
  await flush();
  assert.equal(app.sync.getStatus().waiting, 1);

  click('#desktop-sidebar [data-action="settings"]');
  click("#sync-signout-remove");
  assert.equal($("#sync-dialog").open, true);
  assert.match(
    $("#sync-dialog-body").textContent,
    /1 change hasn't synced yet and will be lost\. Download a backup first\./,
  );
  assert.doesNotMatch($("#sync-dialog-body").textContent, /Your account copy stays online/);
  assert.equal($("#sync-signout-confirm").textContent, "Remove anyway");
  click("#sync-signout-cancel");

  // Case 2b: 2 waiting edits -> plural warning, "Remove anyway"
  input("#capture-title", "Unsynced edit 2");
  submit("#capture-form");
  await flush();
  assert.equal(app.sync.getStatus().waiting, 2);

  click('#desktop-sidebar [data-action="settings"]');
  click("#sync-signout-remove");
  assert.match(
    $("#sync-dialog-body").textContent,
    /2 changes haven't synced yet and will be lost\. Download a backup first\./,
  );
  assert.doesNotMatch($("#sync-dialog-body").textContent, /Your account copy stays online/);
  assert.equal($("#sync-signout-confirm").textContent, "Remove anyway");
  click("#sync-signout-cancel");

  // Case 2c: Status shows waiting: 0, but outbox in storage has entries -> still warns & uses "Remove anyway"
  harness.getRemote().reconnect();
  sched.setOnline(true);
  await flush();
  await app.sync.whenIdle();
  await flush();
  assert.equal(app.sync.getStatus().waiting, 0);

  const rawOutbox = JSON.parse(window.localStorage.getItem(OUTBOX_KEY));
  rawOutbox.entries.push(
    { table: "tasks", id: "t-orphan-1", rev: "r1" },
    { table: "tasks", id: "t-orphan-2", rev: "r2" },
    { table: "tasks", id: "t-orphan-3", rev: "r3" },
  );
  window.localStorage.setItem(OUTBOX_KEY, JSON.stringify(rawOutbox));

  click('#desktop-sidebar [data-action="settings"]');
  click("#sync-signout-remove");
  assert.match(
    $("#sync-dialog-body").textContent,
    /3 changes haven't synced yet and will be lost\. Download a backup first\./,
  );
  assert.doesNotMatch($("#sync-dialog-body").textContent, /Your account copy stays online/);
  assert.equal($("#sync-signout-confirm").textContent, "Remove anyway");
});

test("F005c C-O-03: missing image does not re-request Storage across redraws and clears on onApplied changes or sign-out", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");
  const { SyncError } = await import("../src/sync.js");

  const server = createMemoryServer();
  const seedRemote = server.connect("user-a");
  await seedRemote.pushRows("projects", [
    { user_id: "user-a", id: "p1", name: "Stream", position: 0, deleted: false },
  ]);
  await seedRemote.pushRows("tasks", [
    {
      user_id: "user-a",
      id: "t1",
      project_id: "p1",
      title: "Missing image task",
      description: "Has missing and error images",
      due_date: "2026-10-24",
      priority: "high",
      completed: false,
      created_at: "2026-10-24T10:00:00.000Z",
      attachments: [
        {
          id: "img-null",
          type: "image/webp",
          width: 400,
          height: 300,
          size: 4,
          name: "null.webp",
          createdAt: "2026-10-24T10:00:00.000Z",
        },
        {
          id: "img-err",
          type: "image/webp",
          width: 400,
          height: 300,
          size: 4,
          name: "err.webp",
          createdAt: "2026-10-24T10:00:00.000Z",
        },
      ],
      position: 0,
      deleted: false,
    },
  ]);

  const sched = createF005cFakeScheduler();
  const harness = createFakeAuthHarness({ server });
  const localAtts = createAttachmentStore({ backend: createMemoryBackend() });
  setup(undefined, {
    attachments: localAtts,
    sync: { scheduler: sched, locks: null },
    auth: harness.auth,
    now: () => new Date(sched.now()),
  });
  installUrlSpy();

  await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
  await flush();

  // Fail downloadBlob for img-err with invalid_data on first call (known-missing applies only to null or invalid_data)
  const origDownload = harness.getRemote().downloadBlob;
  let errAttempts = 0;
  harness.getRemote().downloadBlob = async (id) => {
    if (id === "img-err") {
      errAttempts += 1;
      if (errAttempts === 1) {
        throw new SyncError("invalid_data", "Corrupt image");
      }
    }
    return origDownload(id);
  };

  harness.getRemote().clearTrace();
  click('#tasks [data-action="notes"]');
  await flush(8);

  const countDownloads = (id) =>
    harness
      .getRemote()
      .getTrace()
      .filter((e) => e.method === "downloadBlob" && e.id === id).length;

  assert.equal(countDownloads("img-null"), 1);
  assert.equal(errAttempts, 1);

  // Several redraws and opening the image viewer MUST NOT re-request Storage!
  app.draw();
  await flush(6);
  app.draw();
  await flush(6);
  app.draw();
  await flush(6);
  document.querySelector('#tasks .thumb-button[data-attachment-id="img-null"]').click();
  await flush(6);
  assert.equal($("#image-dialog-missing").textContent, "Image not on this device");
  click("#image-dialog-close");

  assert.equal(countDownloads("img-null"), 1, "several redraws still produce only one downloadBlob call");
  assert.equal(errAttempts, 1, "invalid_data error is also cached per session");

  // Upload img-null remotely and push a remote change so onApplied({ changed: true }) clears the set
  const bytes = new Uint8Array([9, 8, 7, 6]);
  await seedRemote.uploadBlob("img-null", new Blob([bytes], { type: "image/webp" }));
  await seedRemote.pushRows("tasks", [
    {
      user_id: "user-a",
      id: "t1",
      project_id: "p1",
      title: "Missing image task updated",
      description: "Has missing and error images",
      due_date: "2026-10-24",
      priority: "high",
      completed: false,
      created_at: "2026-10-24T10:00:00.000Z",
      attachments: [
        {
          id: "img-null",
          type: "image/webp",
          width: 400,
          height: 300,
          size: bytes.length,
          name: "null.webp",
          createdAt: "2026-10-24T10:00:00.000Z",
        },
        {
          id: "img-err",
          type: "image/webp",
          width: 400,
          height: 300,
          size: 4,
          name: "err.webp",
          createdAt: "2026-10-24T10:00:00.000Z",
        },
      ],
      position: 0,
      deleted: false,
    },
  ]);

  await app.sync.syncNow();
  await app.sync.whenIdle();
  await flush(8);

  const loadedThumb = document.querySelector('#tasks .thumb-button[data-attachment-id="img-null"]');
  assert.equal(loadedThumb.dataset.thumbState, "loaded");
  assert.ok(loadedThumb.querySelector("img"));
  assert.equal(countDownloads("img-null"), 2, "retried once after onApplied with changes");

  // Sign out & sign back in clears the missing set as well
  await localAtts.delete("img-err");
  await harness.auth.signOut();
  await flush();
  await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
  await flush();
  harness.getRemote().clearTrace();
  app.draw();
  await flush(8);
  assert.equal(
    harness
      .getRemote()
      .getTrace()
      .filter((e) => e.method === "downloadBlob" && e.id === "img-err").length,
    1,
    "missing set cleared across sign-out / sign-in",
  );
});

test("F005c C-O-04: offline thumbnails and open viewer slide auto-refresh when leaving offline or on window online", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");

  const server = createMemoryServer();
  const imgThumbBytes = new Uint8Array([11, 22, 33, 44]);
  const imgSlideBytes = new Uint8Array([55, 66, 77, 88]);
  const seedRemote = server.connect("user-a");
  await seedRemote.uploadBlob("img-thumb", new Blob([imgThumbBytes], { type: "image/webp" }));
  await seedRemote.uploadBlob("img-slide", new Blob([imgSlideBytes], { type: "image/webp" }));
  await seedRemote.pushRows("projects", [
    { user_id: "user-a", id: "p1", name: "Stream", position: 0, deleted: false },
  ]);
  await seedRemote.pushRows("tasks", [
    {
      user_id: "user-a",
      id: "t1",
      project_id: "p1",
      title: "Offline recovery task",
      description: "Notes",
      due_date: "2026-10-24",
      priority: "medium",
      completed: false,
      created_at: "2026-10-24T10:00:00.000Z",
      attachments: [
        {
          id: "img-thumb",
          type: "image/webp",
          width: 400,
          height: 300,
          size: imgThumbBytes.length,
          name: "thumb.webp",
          createdAt: "2026-10-24T10:00:00.000Z",
        },
        {
          id: "img-slide",
          type: "image/webp",
          width: 400,
          height: 300,
          size: imgSlideBytes.length,
          name: "slide.webp",
          createdAt: "2026-10-24T10:00:00.000Z",
        },
      ],
      position: 0,
      deleted: false,
    },
  ]);

  const sched = createF005cFakeScheduler();
  const harness = createFakeAuthHarness({ server });
  const localAtts = createAttachmentStore({ backend: createMemoryBackend() });
  setup(undefined, {
    attachments: localAtts,
    sync: { scheduler: sched, locks: null },
    auth: harness.auth,
    now: () => new Date(sched.now()),
  });
  installUrlSpy();

  await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
  await flush();

  // Part 1: Go offline, expand notes and open viewer -> both show offline message
  sched.setOnline(false);
  harness.getRemote().disconnect();
  await flush();
  assert.equal(app.sync.getStatus().phase, "offline");

  click('#tasks [data-action="notes"]');
  await flush(8);
  const thumbBtn = document.querySelector('#tasks .thumb-button[data-attachment-id="img-thumb"]');
  assert.equal(thumbBtn.dataset.thumbState, "missing");
  assert.equal(thumbBtn.dataset.thumbOffline, "true");
  assert.equal(thumbBtn.textContent, "Image will download when you're online.");

  document.querySelector('#tasks .thumb-button[data-attachment-id="img-slide"]').click();
  await flush(6);
  assert.equal($("#image-dialog").open, true);
  assert.equal($("#image-dialog-missing").hidden, false);
  assert.equal(
    $("#image-dialog-missing").textContent,
    "Image will download when you're online.",
  );

  // Sync status leaves "offline" -> thumbnail hydrates AND open viewer slide reloads automatically!
  harness.getRemote().reconnect();
  sched.setOnline(true);
  await flush(10);
  await app.sync.whenIdle();
  await flush(10);

  assert.equal(thumbBtn.dataset.thumbState, "loaded");
  assert.ok(thumbBtn.querySelector("img"));
  assert.equal($("#image-dialog-img").hidden, false);
  assert.equal($("#image-dialog-missing").hidden, true);

  // Part 2: window "online" event also refreshes offline thumbnail & open viewer slide
  click("#image-dialog-close");
  await localAtts.delete("img-slide");
  harness.getRemote().disconnect();
  // Status stays "synced", only remote fails offline -> viewer shows offline message
  document.querySelector('#tasks .thumb-button[data-attachment-id="img-slide"]').click();
  await flush(6);
  assert.equal($("#image-dialog-missing").hidden, false);
  assert.equal(
    $("#image-dialog-missing").textContent,
    "Image will download when you're online.",
  );

  harness.getRemote().reconnect();
  window.dispatchEvent(new window.Event("online"));
  await flush(10);
  assert.equal($("#image-dialog-img").hidden, false);
  assert.equal($("#image-dialog-missing").hidden, true);
});

test("F005c C-O-07: merge dialog handles cancelled resolveMerge without leaving buttons disabled and updates mode on stale kind change", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");

  const server = createMemoryServer();
  server.injectRow("user-a", "projects", {
    id: "p-acc",
    name: "Account",
    position: 0,
    deleted: false,
  });
  const sched = createF005cFakeScheduler();
  const harness = createFakeAuthHarness({ server });
  setup(fixture(), {
    sync: { scheduler: sched, locks: null },
    auth: harness.auth,
    now: () => new Date(sched.now()),
  });

  await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
  await flush();
  assert.equal($("#sync-dialog").open, true);

  // 1. resolveMerge returns { applied: false, cancelled: true } -> re-renders with error, buttons enabled
  const origResolve = app.sync.resolveMerge;
  app.sync.resolveMerge = async () => ({ applied: false, cancelled: true });
  click("#sync-merge-combine");
  await flush(6);
  assert.equal($("#sync-dialog").open, true);
  assert.ok($("#sync-dialog-error").textContent.trim().length > 0);
  assert.equal($("#sync-merge-combine").disabled, false);
  assert.equal($("#sync-merge-cancel").disabled, false);

  // 2. resolveMerge returns { applied: false, stale: true, mergeRequest } with a different kind -> updates mode!
  app.sync.resolveMerge = async () => ({
    applied: false,
    stale: true,
    mergeRequest: {
      kind: "account-switch",
      revision: "rev-switch-2",
      message: "This device has data from another account.",
      deviceCounts: { projects: 1, tasks: 1 },
      confirmLabel: "Use the new account",
    },
  });
  click("#sync-merge-combine");
  await flush(6);
  assert.equal($("#sync-dialog").open, true);
  assert.equal($("#sync-dialog-title").textContent, "Switch accounts?");
  assert.match(
    $("#sync-dialog-status").textContent,
    /Data changed while you were deciding\. Review the updated summary\./,
  );
  assert.ok($("#sync-switch-confirm"));
  assert.equal($("#sync-switch-confirm").disabled, false);
  app.sync.resolveMerge = origResolve;
});

test("F005c R2-C-01: loadSyncDialogs failure resets promise, shows reload copy in #sync-status, and renders on retry without unhandled rejections", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");
  const server = createMemoryServer();
  const sched = createF005cFakeScheduler();
  const harness = createFakeAuthHarness({ server });

  let shouldFail = true;
  let loadCalls = 0;
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  try {
    setup(fixture(), {
      sync: { scheduler: sched, locks: null },
      auth: harness.auth,
      now: () => new Date(sched.now()),
      loadSyncDialogsModule: async () => {
        loadCalls += 1;
        if (shouldFail) {
          throw new Error("ChunkLoadError: Loading sync-ui failed");
        }
        return import("../src/sync-dialogs.js");
      },
    });

    await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
    await flush(8);
    // Additional status event while loader still fails must not cause unhandled rejections
    await app.sync.syncNow();
    await flush(8);

    click('#desktop-sidebar [data-action="settings"]');
    await flush(8);

    assert.equal(unhandled.length, 0, "no unhandled rejections when sync-ui chunk fails");
    assert.ok(loadCalls >= 1);
    assert.equal(
      $("#sync-status").textContent,
      "Couldn't load sync controls. Reload the page.",
    );
    assert.equal($("#sync-controls").hidden, true);

    // Retry once the loader works again -> renders signed-in controls cleanly
    const callsBeforeRetry = loadCalls;
    shouldFail = false;
    click("#settings-dialog [data-close]");
    click('#desktop-sidebar [data-action="settings"]');
    await flush(8);

    assert.equal(unhandled.length, 0, "no unhandled rejections on retry");
    assert.ok(loadCalls > callsBeforeRetry, "loader was called again after reset");
    assert.equal($("#sync-status").textContent, "Synced as h…@example.com");
    assert.equal($("#sync-controls").hidden, false);
    assert.equal($("#sync-now").textContent, "Sync now");
    assert.equal($("#sync-signout").textContent, "Sign out");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("F005c R2-C-02: renderSignedInSection updates in place so focus stays on #sync-now across syncing -> synced", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");
  const server = createMemoryServer();
  const sched = createF005cFakeScheduler();
  const harness = createFakeAuthHarness({ server });

  setup(fixture(), {
    sync: { scheduler: sched, locks: null },
    auth: harness.auth,
    now: () => new Date(sched.now()),
  });

  await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
  await flush(6);

  click('#desktop-sidebar [data-action="settings"]');
  await flush(4);
  const syncNowButton = $("#sync-now");
  assert.ok(syncNowButton);
  syncNowButton.focus();
  assert.equal(document.activeElement, syncNowButton);

  const gate = harness.getRemote().pauseNext("pullSince");
  syncNowButton.click();
  await gate.started;
  await flush(4);

  assert.equal($("#sync-now"), syncNowButton, "button element is updated in place during syncing");
  assert.equal(syncNowButton.disabled, true);
  assert.equal(document.activeElement, syncNowButton, "focus stays on #sync-now while syncing");
  assert.match($("#sync-last-synced").textContent, /^Syncing…/);

  gate.release();
  await app.sync.whenIdle();
  await flush(4);

  assert.equal($("#sync-now"), syncNowButton, "button element stays the same when synced");
  assert.equal(syncNowButton.disabled, false);
  assert.equal(document.activeElement, syncNowButton, "focus stays on #sync-now after synced");
  assert.match($("#sync-last-synced").textContent, /^Last synced/);
});

test("F005c R2-C-04: transient and access_denied image errors are not marked known-missing and auto-retry on leaving error or reconnect without looping", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");
  const { SyncError } = await import("../src/sync.js");

  const server = createMemoryServer();
  const transientBytes = new Uint8Array([1, 3, 5, 7]);
  const deniedBytes = new Uint8Array([2, 4, 6, 8]);
  const seedRemote = server.connect("user-a");
  await seedRemote.uploadBlob("img-transient", new Blob([transientBytes], { type: "image/webp" }));
  await seedRemote.uploadBlob("img-denied", new Blob([deniedBytes], { type: "image/webp" }));
  await seedRemote.pushRows("projects", [
    { user_id: "user-a", id: "p1", name: "Stream", position: 0, deleted: false },
  ]);
  await seedRemote.pushRows("tasks", [
    {
      user_id: "user-a",
      id: "t1",
      project_id: "p1",
      title: "Retryable image errors task",
      description: "Notes",
      due_date: "2026-10-24",
      priority: "medium",
      completed: false,
      created_at: "2026-10-24T10:00:00.000Z",
      attachments: [
        {
          id: "img-transient",
          type: "image/webp",
          width: 400,
          height: 300,
          size: transientBytes.length,
          name: "transient.webp",
          createdAt: "2026-10-24T10:00:00.000Z",
        },
        {
          id: "img-denied",
          type: "image/webp",
          width: 400,
          height: 300,
          size: deniedBytes.length,
          name: "denied.webp",
          createdAt: "2026-10-24T10:00:00.000Z",
        },
        {
          id: "img-invalid",
          type: "image/webp",
          width: 400,
          height: 300,
          size: 4,
          name: "invalid.webp",
          createdAt: "2026-10-24T10:00:00.000Z",
        },
      ],
      position: 0,
      deleted: false,
    },
  ]);

  const sched = createF005cFakeScheduler();
  const harness = createFakeAuthHarness({ server });
  const localAtts = createAttachmentStore({ backend: createMemoryBackend() });
  setup(undefined, {
    attachments: localAtts,
    sync: { scheduler: sched, locks: null },
    auth: harness.auth,
    now: () => new Date(sched.now()),
  });
  installUrlSpy();

  await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
  await flush(6);

  let failTransient = true;
  let failDenied = true;
  const attempts = { "img-transient": 0, "img-denied": 0, "img-invalid": 0 };
  const origDownload = harness.getRemote().downloadBlob;
  harness.getRemote().downloadBlob = async (id) => {
    if (id in attempts) attempts[id] += 1;
    if (id === "img-transient" && failTransient) {
      throw new SyncError("transient", "Service temporarily unavailable");
    }
    if (id === "img-denied" && failDenied) {
      throw new SyncError("access_denied", "Token expired");
    }
    if (id === "img-invalid") {
      throw new SyncError("invalid_data", "Corrupt image");
    }
    return origDownload(id);
  };

  // Put sync engine into error phase first
  harness.getRemote().failNext("pullSince", new SyncError("transient", "Temporary server error"));
  await app.sync.syncNow();
  await app.sync.whenIdle();
  await flush(6);
  assert.equal(app.sync.getStatus().phase, "error");

  // Expand notes -> all three images fail once; transient & access_denied are tagged for retry, invalid_data is known-missing
  click('#tasks [data-action="notes"]');
  await flush(10);

  const transientThumb = document.querySelector('#tasks .thumb-button[data-attachment-id="img-transient"]');
  const deniedThumb = document.querySelector('#tasks .thumb-button[data-attachment-id="img-denied"]');
  const invalidThumb = document.querySelector('#tasks .thumb-button[data-attachment-id="img-invalid"]');

  assert.equal(transientThumb.dataset.thumbState, "missing");
  assert.equal(transientThumb.dataset.thumbRetry, "true");
  assert.equal(transientThumb.dataset.thumbOffline, undefined);
  assert.equal(transientThumb.textContent, "Image not on this device");

  assert.equal(deniedThumb.dataset.thumbState, "missing");
  assert.equal(deniedThumb.dataset.thumbRetry, "true");
  assert.equal(deniedThumb.dataset.thumbOffline, undefined);
  assert.equal(deniedThumb.textContent, "Image not on this device");

  assert.equal(invalidThumb.dataset.thumbState, "missing");
  assert.equal(invalidThumb.dataset.thumbRetry, undefined);
  assert.equal(invalidThumb.textContent, "Image not on this device");

  assert.equal(attempts["img-transient"], 1);
  assert.equal(attempts["img-denied"], 1);
  assert.equal(attempts["img-invalid"], 1);

  // Open viewer on img-transient while still failing -> shows missing copy, no retry loop
  transientThumb.click();
  await flush(8);
  assert.equal($("#image-dialog").open, true);
  assert.equal($("#image-dialog-missing").textContent, "Image not on this device");
  assert.equal(attempts["img-transient"], 2);
  await flush(8);
  assert.equal(attempts["img-transient"], 2, "failed download does not loop");

  // Case 1: Leaving error phase (error -> syncing -> synced) auto-retries transient thumb and open viewer slide
  failTransient = false;
  await app.sync.syncNow();
  await app.sync.whenIdle();
  await flush(10);

  assert.equal(transientThumb.dataset.thumbState, "loaded");
  assert.ok(transientThumb.querySelector("img"));
  assert.equal($("#image-dialog-img").hidden, false);
  assert.equal($("#image-dialog-missing").hidden, true);
  assert.equal(attempts["img-invalid"], 1, "invalid_data stays known-missing and is not retried");

  // img-denied was retried once when leaving error (still failing) and must not loop
  const deniedCountAfterErrorExit = attempts["img-denied"];
  assert.equal(deniedCountAfterErrorExit, 2);
  assert.equal(deniedThumb.dataset.thumbRetry, "true");
  await flush(8);
  assert.equal(attempts["img-denied"], deniedCountAfterErrorExit, "still-failing access_denied does not loop");

  // R3-C-02: an ordinary pass (synced -> syncing -> synced) is not a recovery and must not retry images.
  assert.equal(app.sync.getStatus().phase, "synced");
  await app.sync.syncNow();
  await app.sync.whenIdle();
  await flush(10);
  assert.equal(attempts["img-denied"], deniedCountAfterErrorExit, "synced -> synced does not retry images");

  // R3-C-01: a pass that fails again (error -> syncing -> error) is not a recovery either.
  harness.getRemote().failNext("pullSince", new SyncError("transient", "Temporary server error"));
  await app.sync.syncNow();
  await app.sync.whenIdle();
  await flush(6);
  assert.equal(app.sync.getStatus().phase, "error");
  harness.getRemote().failNext("pullSince", new SyncError("transient", "Temporary server error"));
  await app.sync.syncNow();
  await app.sync.whenIdle();
  await flush(10);
  assert.equal(app.sync.getStatus().phase, "error");
  assert.equal(attempts["img-denied"], deniedCountAfterErrorExit, "error -> syncing -> error does not retry images");

  // Case 2: Open viewer on img-denied while still failing, then reconnect (window online) auto-retries both thumb and viewer
  click("#image-dialog-close");
  deniedThumb.click();
  await flush(8);
  assert.equal($("#image-dialog").open, true);
  assert.equal($("#image-dialog-missing").textContent, "Image not on this device");

  failDenied = false;
  window.dispatchEvent(new window.Event("online"));
  await flush(10);

  assert.equal(deniedThumb.dataset.thumbState, "loaded");
  assert.ok(deniedThumb.querySelector("img"));
  assert.equal($("#image-dialog-img").hidden, false);
  assert.equal($("#image-dialog-missing").hidden, true);
  assert.equal(attempts["img-invalid"], 1, "invalid_data still not retried on reconnect");
});

test("F005c R2-C-05: <720px topbar CSS overrides are scoped to visible #sync-indicator so signed-out layout matches HEAD", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const mediaMatch = css.match(/@media\s*\(max-width:\s*719px\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(mediaMatch, "found @media (max-width: 719px) block");
  const mobileCss = mediaMatch[1];

  assert.doesNotMatch(
    mobileCss,
    /\.topbar\s*(?:time\s*)?\{/,
    "mobile topbar overrides must not apply to unscoped .topbar",
  );
  assert.match(
    mobileCss,
    /\.topbar:has\(#sync-indicator:not\(\[hidden\]\)\)\s*\{/,
    "mobile topbar gap/padding scoped to visible #sync-indicator",
  );
  assert.match(
    mobileCss,
    /\.topbar:has\(#sync-indicator:not\(\[hidden\]\)\)\s+time\s*\{/,
    "mobile topbar time truncation scoped to visible #sync-indicator",
  );

  // Unconfigured and signed-out builds keep #sync-indicator hidden
  setup(fixture());
  assert.equal($("#sync-indicator").hidden, true);
});

test("F005c R2-C-06: known-missing images never flash 'Downloading image…' in thumbnails or viewer", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");
  const server = createMemoryServer();
  const seedRemote = server.connect("user-a");
  await seedRemote.pushRows("projects", [
    { user_id: "user-a", id: "p1", name: "Stream", position: 0, deleted: false },
  ]);
  await seedRemote.pushRows("tasks", [
    {
      user_id: "user-a",
      id: "t1",
      project_id: "p1",
      title: "Known-missing flash check",
      description: "Notes",
      due_date: "2026-10-24",
      priority: "medium",
      completed: false,
      created_at: "2026-10-24T10:00:00.000Z",
      attachments: [
        {
          id: "img-gone",
          type: "image/webp",
          width: 400,
          height: 300,
          size: 4,
          name: "gone.webp",
          createdAt: "2026-10-24T10:00:00.000Z",
        },
      ],
      position: 0,
      deleted: false,
    },
  ]);

  const sched = createF005cFakeScheduler();
  const harness = createFakeAuthHarness({ server });
  const localAtts = createAttachmentStore({ backend: createMemoryBackend() });
  setup(undefined, {
    attachments: localAtts,
    sync: { scheduler: sched, locks: null },
    auth: harness.auth,
    now: () => new Date(sched.now()),
  });
  installUrlSpy();

  await harness.emitSignIn({ id: "user-a", email: "hans@example.com" });
  await flush(6);

  // First load populates knownMissingAttachments for img-gone
  click('#tasks [data-action="notes"]');
  await flush(8);
  assert.equal(
    harness.getRemote().getTrace().filter((e) => e.method === "downloadBlob" && e.id === "img-gone").length,
    1,
  );
  harness.getRemote().clearTrace();

  // Observe every DOM mutation on #tasks and #image-dialog-missing to catch any transient flash (kills M9 & M10)
  const thumbFlashes = [];
  const viewerFlashes = [];
  const recordContainsDownloading = (records, bucket) => {
    for (const rec of records) {
      for (const node of [...rec.addedNodes, ...rec.removedNodes]) {
        if ((node.textContent || "").includes("Downloading image…")) {
          bucket.push(`node:${node.textContent}`);
        }
      }
      if (rec.type === "characterData" && (rec.target.textContent || "").includes("Downloading image…")) {
        bucket.push(`text:${rec.target.textContent}`);
      }
      if (rec.type === "attributes") {
        const attrVal = rec.target.getAttribute?.(rec.attributeName) || "";
        if (
          (rec.attributeName === "data-thumb-state" &&
            (attrVal === "downloading" || rec.oldValue === "downloading")) ||
          (rec.attributeName === "class" &&
            (attrVal.includes("is-downloading") || (rec.oldValue || "").includes("is-downloading")))
        ) {
          bucket.push(`attr:${rec.attributeName}=${attrVal}|old=${rec.oldValue}`);
        }
      }
    }
  };

  const thumbObserver = new window.MutationObserver((records) =>
    recordContainsDownloading(records, thumbFlashes),
  );
  const viewerObserver = new window.MutationObserver((records) =>
    recordContainsDownloading(records, viewerFlashes),
  );
  thumbObserver.observe($("#tasks"), {
    subtree: true,
    childList: true,
    attributes: true,
    attributeOldValue: true,
    characterData: true,
  });
  viewerObserver.observe($("#image-dialog-missing"), {
    subtree: true,
    childList: true,
    characterData: true,
  });

  try {
    // Redrawing must not flash "Downloading image…" on the thumbnail (kills M9)
    app.draw();
    await flush(8);
    const thumb = document.querySelector('#tasks .thumb-button[data-attachment-id="img-gone"]');
    assert.equal(thumb.dataset.thumbState, "missing");
    assert.equal(thumb.textContent, "Image not on this device");
    assert.deepEqual(thumbFlashes, [], "thumbnail never flashes Downloading image… for known-missing ID");

    // Opening the viewer must not flash "Downloading image…" in #image-dialog-missing (kills M10)
    thumb.click();
    await flush(8);
    assert.equal($("#image-dialog").open, true);
    assert.equal($("#image-dialog-missing").hidden, false);
    assert.equal($("#image-dialog-missing").textContent, "Image not on this device");
    assert.deepEqual(viewerFlashes, [], "viewer never flashes Downloading image… for known-missing ID");

    assert.equal(
      harness.getRemote().getTrace().filter((e) => e.method === "downloadBlob").length,
      0,
    );
  } finally {
    thumbObserver.disconnect();
    viewerObserver.disconnect();
  }
});

test("F005c R2-C-06: onAccountSwitch revokes active object URLs and clears known-missing attachments", async () => {
  const { createMemoryServer } = await import("../src/sync-remote-memory.js");
  const { createSyncEngine } = await import("../src/sync.js");

  // Part 1: Direct onAccountSwitch callback revokes active object URLs and clears knownMissingAttachments
  // without relying on onApplied, onStatus, or auth.onChange (kills M12)
  {
    const server = createMemoryServer();
    const loadedBytes = new Uint8Array([10, 20, 30, 40]);
    const laterBytes = new Uint8Array([50, 60, 70, 80]);
    const seedRemote = server.connect("user-a");
    await seedRemote.uploadBlob("img-loaded", new Blob([loadedBytes], { type: "image/webp" }));
    await seedRemote.pushRows("projects", [
      { user_id: "user-a", id: "p1", name: "Stream", position: 0, deleted: false },
    ]);
    await seedRemote.pushRows("tasks", [
      {
        user_id: "user-a",
        id: "t1",
        project_id: "p1",
        title: "Account switch cleanup",
        description: "Notes",
        due_date: "2026-10-24",
        priority: "medium",
        completed: false,
        created_at: "2026-10-24T10:00:00.000Z",
        attachments: [
          {
            id: "img-loaded",
            type: "image/webp",
            width: 400,
            height: 300,
            size: loadedBytes.length,
            name: "loaded.webp",
            createdAt: "2026-10-24T10:00:00.000Z",
          },
          {
            id: "img-missing",
            type: "image/webp",
            width: 400,
            height: 300,
            size: laterBytes.length,
            name: "missing.webp",
            createdAt: "2026-10-24T10:00:00.000Z",
          },
        ],
        position: 0,
        deleted: false,
      },
    ]);

    const sched = createF005cFakeScheduler();
    const harness = createFakeAuthHarness({ server });
    const localAtts = createAttachmentStore({ backend: createMemoryBackend() });
    let capturedSyncHost = null;
    setup(undefined, {
      attachments: localAtts,
      sync: (syncHost) => {
        capturedSyncHost = syncHost;
        return createSyncEngine({ ...syncHost, scheduler: sched, locks: null });
      },
      auth: harness.auth,
      now: () => new Date(sched.now()),
    });
    const urls = installUrlSpy();

    await harness.emitSignIn({ id: "user-a", email: "a@example.com" });
    await flush(6);

    click('#tasks [data-action="notes"]');
    await flush(8);

    const loadedImg = document.querySelector('#tasks .thumb-button[data-attachment-id="img-loaded"] img');
    assert.ok(loadedImg, "img-loaded rendered");
    const activeBlobUrl = loadedImg.src;
    assert.ok(urls.created.includes(activeBlobUrl));
    assert.ok(!urls.revoked.includes(activeBlobUrl), "active object URL not yet revoked");

    // Verify img-missing is cached in knownMissingAttachments
    harness.getRemote().clearTrace();
    app.draw();
    await flush(6);
    assert.equal(
      harness.getRemote().getTrace().filter((e) => e.method === "downloadBlob" && e.id === "img-missing").length,
      0,
    );

    // Upload img-missing now and invoke onAccountSwitch() directly
    await seedRemote.uploadBlob("img-missing", new Blob([laterBytes], { type: "image/webp" }));
    capturedSyncHost.onAccountSwitch();

    assert.ok(
      urls.revoked.includes(activeBlobUrl),
      "onAccountSwitch revokes active object URLs",
    );

    // Without any onApplied / onStatus / auth change, redrawing now retries img-missing because onAccountSwitch cleared knownMissingAttachments
    harness.getRemote().clearTrace();
    app.draw();
    await flush(8);
    assert.equal(
      harness.getRemote().getTrace().filter((e) => e.method === "downloadBlob" && e.id === "img-missing").length,
      1,
      "onAccountSwitch cleared knownMissingAttachments",
    );
    const nowLoaded = document.querySelector('#tasks .thumb-button[data-attachment-id="img-missing"]');
    assert.equal(nowLoaded.dataset.thumbState, "loaded");
    assert.ok(nowLoaded.querySelector("img"));

    app.destroy();
    dom.window.close();
  }

  // Part 2: End-to-end account switch with shared attachment ID revokes user A's URL and downloads user B's blob
  {
    const server = createMemoryServer();
    const bytesA = new Uint8Array([1, 1, 1, 1]);
    const bytesB = new Uint8Array([9, 9, 9, 9]);
    const seedA = server.connect("user-a");
    await seedA.uploadBlob("img-shared", new Blob([bytesA], { type: "image/webp" }));
    await seedA.pushRows("projects", [
      { user_id: "user-a", id: "pa", name: "Account A", position: 0, deleted: false },
    ]);
    await seedA.pushRows("tasks", [
      {
        user_id: "user-a",
        id: "ta",
        project_id: "pa",
        title: "Task A",
        description: "Notes A",
        due_date: "2026-10-24",
        priority: "medium",
        completed: false,
        created_at: "2026-10-24T10:00:00.000Z",
        attachments: [
          {
            id: "img-shared",
            type: "image/webp",
            width: 400,
            height: 300,
            size: bytesA.length,
            name: "shared.webp",
            createdAt: "2026-10-24T10:00:00.000Z",
          },
        ],
        position: 0,
        deleted: false,
      },
    ]);

    const seedB = server.connect("user-b");
    await seedB.uploadBlob("img-shared", new Blob([bytesB], { type: "image/webp" }));
    await seedB.pushRows("projects", [
      { user_id: "user-b", id: "pb", name: "Account B", position: 0, deleted: false },
    ]);
    await seedB.pushRows("tasks", [
      {
        user_id: "user-b",
        id: "tb",
        project_id: "pb",
        title: "Task B",
        description: "Notes B",
        due_date: "2026-10-24",
        priority: "medium",
        completed: false,
        created_at: "2026-10-24T10:00:00.000Z",
        attachments: [
          {
            id: "img-shared",
            type: "image/webp",
            width: 400,
            height: 300,
            size: bytesB.length,
            name: "shared.webp",
            createdAt: "2026-10-24T10:00:00.000Z",
          },
        ],
        position: 0,
        deleted: false,
      },
    ]);

    const sched = createF005cFakeScheduler();
    const harness = createFakeAuthHarness({ server });
    const localAtts = createAttachmentStore({ backend: createMemoryBackend() });
    setup(undefined, {
      attachments: localAtts,
      sync: { scheduler: sched, locks: null },
      auth: harness.auth,
      now: () => new Date(sched.now()),
    });
    const urls = installUrlSpy();

    await harness.emitSignIn({ id: "user-a", email: "a@example.com" });
    await flush(6);
    click('#tasks [data-action="notes"]');
    await flush(8);
    const urlA = document.querySelector('#tasks .thumb-button[data-attachment-id="img-shared"] img')?.src;
    assert.ok(urlA);

    await harness.auth.signOut();
    await harness.emitSignIn({ id: "user-b", email: "b@example.com" });
    await flush(6);
    assert.equal($("#sync-dialog").open, true);
    click("#sync-switch-confirm");
    await flush(6);
    await app.sync.whenIdle();
    await flush(8);

    assert.ok(urls.revoked.includes(urlA), "user A's object URL revoked on account switch");
    click('#tasks [data-action="notes"]');
    await flush(8);
    const urlB = document.querySelector('#tasks .thumb-button[data-attachment-id="img-shared"] img')?.src;
    assert.ok(urlB);
    assert.notEqual(urlB, urlA, "user B renders its own freshly downloaded blob URL");
  }
});
