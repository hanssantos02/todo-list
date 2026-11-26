import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { mountApp } from "../src/app.js";
import { exportBackup } from "../src/storage.js";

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
  app = mountApp({
    storage: dom.window.localStorage,
    now: () => fixed,
    ...options,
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
