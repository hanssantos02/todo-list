import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  monthGrid,
  shiftMonth,
  shiftDay,
  shiftDayByMonth,
  weekEdge,
} from "../src/views.js";

const task = (id, fields = {}) => ({
  id,
  title: id,
  description: "",
  dueDate: "",
  priority: "medium",
  completed: false,
  createdAt: "",
  ...fields,
});

function expectedMonthDays(year, month) {
  const count = new Date(year, month, 0).getDate();
  const prefix = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
  return Array.from(
    { length: count },
    (_, i) => `${prefix}-${String(i + 1).padStart(2, "0")}`,
  );
}

test("monthGrid builds complete Sun-Sat weeks for 4-, 5-, 6-week and DST months", () => {
  const cases = [
    ["2026-08", 6, "2026-07-26", "2026-09-05"],
    ["2026-02", 4, "2026-02-01", "2026-02-28"],
    ["2027-02", 5, "2027-01-31", "2027-03-06"],
    ["2026-11", 5, "2026-11-01", "2026-12-05"], // Nov 1 2026 DST fall-back
    ["2027-03", 5, "2027-02-28", "2027-04-03"], // Mar 14 2027 DST spring-forward
    ["2026-12", 5, "2026-11-29", "2027-01-02"], // Year boundary
  ];

  for (const [monthIso, weekCount, firstDate, lastDate] of cases) {
    const grid = monthGrid([], monthIso, {}, `${monthIso}-15`);
    assert.equal(grid.month, monthIso);
    assert.equal(grid.weeks.length, weekCount, `${monthIso} week count`);
    for (const week of grid.weeks) assert.equal(week.length, 7);

    const flat = grid.weeks.flat();
    assert.equal(flat[0].date, firstDate, `${monthIso} first cell`);
    assert.equal(flat.at(-1).date, lastDate, `${monthIso} last cell`);

    // Every cell date is unique and strictly increasing
    for (let i = 1; i < flat.length; i++) {
      assert.ok(
        flat[i - 1].date < flat[i].date,
        `${monthIso} order ${flat[i - 1].date} < ${flat[i].date}`,
      );
    }

    // Every calendar day of the month appears exactly once with inMonth=true
    const [year, month] = monthIso.split("-").map(Number);
    const inMonthDates = flat.filter((c) => c.inMonth).map((c) => c.date);
    assert.deepEqual(inMonthDates, expectedMonthDays(year, month));

    // Exactly one today cell
    const todayCells = flat.filter((c) => c.isToday);
    assert.equal(todayCells.length, 1);
    assert.equal(todayCells[0].date, `${monthIso}-15`);
  }
});

test("calendar date helpers cross year boundaries and clamp month lengths across DST", () => {
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  assert.equal(shiftMonth("2027-01", -1), "2026-12");
  assert.equal(shiftDay("2026-11-01", -1), "2026-10-31");
  assert.equal(shiftDay("2026-11-01", 1), "2026-11-02");
  assert.equal(shiftDay("2027-03-14", 1), "2027-03-15");
  assert.equal(shiftDay("2027-03-14", -1), "2027-03-13");
  assert.equal(shiftDayByMonth("2026-01-31", 1), "2026-02-28");
  assert.equal(shiftDayByMonth("2026-03-31", -1), "2026-02-28");
  assert.equal(shiftDayByMonth("2026-12-31", 1), "2027-01-31");
  assert.equal(shiftDayByMonth("2024-02-29", 12), "2025-02-28");
  assert.equal(weekEdge("2026-11-26", false), "2026-11-22");
  assert.equal(weekEdge("2026-11-26", true), "2026-11-28");
});

test("monthGrid buckets by dueDate, orders open by priority then entry order, done after, and skips invalid/undated", () => {
  const projects = [
    {
      id: "p1",
      name: "Work",
      todos: [
        task("low-1", { dueDate: "2026-11-26", priority: "low" }),
        task("done-1", {
          dueDate: "2026-11-26",
          priority: "high",
          completed: true,
        }),
        task("med-1", { dueDate: "2026-11-26", priority: "medium" }),
        task("high-1", { dueDate: "2026-11-26", priority: "high" }),
        task("high-2", { dueDate: "2026-11-26", priority: "high" }),
        task("done-2", {
          dueDate: "2026-11-26",
          priority: "low",
          completed: true,
        }),
        task("undated", { dueDate: "" }),
        task("bad-date", { dueDate: "2026-02-30" }),
        task("legacy-text", { dueDate: "next tuesday" }),
        task("trailing", { dueDate: "2026-12-01", priority: "medium" }),
      ],
    },
  ];
  const before = structuredClone(projects);
  const grid = monthGrid(projects, "2026-11", {}, "2026-11-26");
  const cells = grid.weeks.flat();

  const nov26 = cells.find((c) => c.date === "2026-11-26");
  assert.equal(nov26.isToday, true);
  assert.equal(nov26.inMonth, true);
  assert.deepEqual(
    nov26.open.map((r) => r.todo.id),
    ["high-1", "high-2", "med-1", "low-1"],
  );
  assert.deepEqual(
    nov26.done.map((r) => r.todo.id),
    ["done-1", "done-2"],
  );

  // Trailing neighbouring-month cell still receives its tasks
  const dec1 = cells.find((c) => c.date === "2026-12-01");
  assert.equal(dec1.inMonth, false);
  assert.deepEqual(
    dec1.open.map((r) => r.todo.id),
    ["trailing"],
  );

  // Invalid / undated tasks never appear anywhere in the grid
  const allGridIds = cells.flatMap((c) =>
    [...c.open, ...c.done].map((r) => r.todo.id),
  );
  assert.equal(allGridIds.includes("undated"), false);
  assert.equal(allGridIds.includes("bad-date"), false);
  assert.equal(allGridIds.includes("legacy-text"), false);
  assert.deepEqual(projects, before);
});

test("monthGrid intersects project, priority, status and search filters and ignores due filter", () => {
  const projects = [
    {
      id: "p1",
      name: "Work",
      todos: [
        task("t1", {
          title: "Stream overlay",
          description: "OBS scene",
          dueDate: "2026-11-10",
          priority: "high",
        }),
        task("t2", {
          title: "Stream script",
          dueDate: "2026-11-10",
          priority: "low",
          completed: true,
        }),
      ],
    },
    {
      id: "p2",
      name: "Home",
      todos: [
        task("t3", {
          title: "Stream audio check",
          dueDate: "2026-11-10",
          priority: "high",
        }),
      ],
    },
  ];
  const cellOf = (opts) =>
    monthGrid(projects, "2026-11", opts, "2026-11-26")
      .weeks.flat()
      .find((c) => c.date === "2026-11-10");

  // Ignores due filter (even "upcoming" doesn't hide past Nov 10)
  const withDue = cellOf({ due: "upcoming" });
  assert.equal(withDue.open.length, 2);
  assert.equal(withDue.done.length, 1);

  // Project + priority + status + search intersection
  const narrowed = cellOf({
    projectId: "p1",
    priority: "high",
    status: "open",
    query: "  obs ",
  });
  assert.deepEqual(
    narrowed.open.map((r) => r.todo.id),
    ["t1"],
  );
  assert.equal(narrowed.done.length, 0);

  // Completed status only
  const doneOnly = cellOf({ status: "completed" });
  assert.equal(doneOnly.open.length, 0);
  assert.deepEqual(
    doneOnly.done.map((r) => r.todo.id),
    ["t2"],
  );
});

test("monthGrid handles 30 tasks on one day and 600-task / 30-project fixture under 50 ms", () => {
  const crowded = [
    {
      id: "busy",
      name: "Busy",
      todos: Array.from({ length: 30 }, (_, i) =>
        task(`busy-${i}`, {
          dueDate: "2026-11-26",
          priority: i % 3 === 0 ? "high" : "medium",
          completed: i >= 25,
        }),
      ),
    },
  ];
  const crowdedCell = monthGrid(crowded, "2026-11", {}, "2026-11-26")
    .weeks.flat()
    .find((c) => c.date === "2026-11-26");
  assert.equal(crowdedCell.open.length, 25);
  assert.equal(crowdedCell.done.length, 5);
  assert.equal(crowdedCell.open.length + crowdedCell.done.length - 3, 27);

  const large = Array.from({ length: 30 }, (_, p) => ({
    id: `p-${p}`,
    name: `Project ${p}`,
    todos: Array.from({ length: 20 }, (_, t) =>
      task(`t-${p}-${t}`, {
        dueDate: `2026-11-${String(((p * 20 + t) % 30) + 1).padStart(2, "0")}`,
        priority: ["high", "medium", "low"][t % 3],
        completed: t % 5 === 0,
      }),
    ),
  }));
  const start = performance.now();
  const grid = monthGrid(large, "2026-11", {}, "2026-11-26");
  const elapsed = performance.now() - start;
  const total = grid.weeks
    .flat()
    .reduce((sum, c) => sum + c.open.length + c.done.length, 0);
  assert.equal(total, 600);
  assert.ok(elapsed < 50, `Expected monthGrid < 50ms, took ${elapsed.toFixed(2)}ms`);
});
