import { isValidDate } from "./todo.js";

export function localDate(date = new Date()) {
  return `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function dateStatus(iso, completed = false, today = localDate()) {
  if (completed) return "completed";
  if (!isValidDate(iso)) return "undated";
  return iso < today ? "overdue" : iso === today ? "today" : "upcoming";
}

function calendarDate(iso) {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(12, 0, 0, 0);
  return date;
}

export function prettyDate(iso) {
  if (!isValidDate(iso)) return "No due date";
  return calendarDate(iso).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function fullDate(iso) {
  if (!isValidDate(iso)) return "No due date";
  return calendarDate(iso).toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

function parseMonthIso(monthIso, fallbackToday) {
  if (typeof monthIso === "string" && /^\d{4}-\d{2}$/.test(monthIso)) {
    const [year, month] = monthIso.split("-").map(Number);
    if (year > 0 && month >= 1 && month <= 12) return [year, month];
  }
  const fallback = isValidDate(fallbackToday) ? fallbackToday : localDate();
  return fallback.slice(0, 7).split("-").map(Number);
}

export function monthLabel(monthIso) {
  const [year, month] = parseMonthIso(monthIso, localDate());
  const date = new Date(0);
  date.setFullYear(year, month - 1, 1);
  date.setHours(12, 0, 0, 0);
  return date.toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });
}

export function shiftMonth(monthIso, delta) {
  const [year, month] = parseMonthIso(monthIso, localDate());
  const date = new Date(0);
  date.setFullYear(year, month - 1 + delta, 1);
  date.setHours(12, 0, 0, 0);
  return localDate(date).slice(0, 7);
}

export function shiftDay(iso, delta) {
  const date = calendarDate(iso);
  date.setDate(date.getDate() + delta);
  date.setHours(12, 0, 0, 0);
  return localDate(date);
}

export function shiftDayByMonth(iso, delta) {
  const [year, month, day] = iso.split("-").map(Number);
  const first = new Date(0);
  first.setFullYear(year, month - 1 + delta, 1);
  first.setHours(12, 0, 0, 0);
  const targetYear = first.getFullYear();
  const targetMonth = first.getMonth();
  const last = new Date(0);
  last.setFullYear(targetYear, targetMonth + 1, 0);
  last.setHours(12, 0, 0, 0);
  const clamped = new Date(0);
  clamped.setFullYear(targetYear, targetMonth, Math.min(day, last.getDate()));
  clamped.setHours(12, 0, 0, 0);
  return localDate(clamped);
}

export function weekEdge(iso, end = false) {
  const date = calendarDate(iso);
  const offset = end ? 6 - date.getDay() : -date.getDay();
  date.setDate(date.getDate() + offset);
  date.setHours(12, 0, 0, 0);
  return localDate(date);
}

export function allTasks(projects) {
  return projects.flatMap((project) =>
    project.todos.map((todo) => ({ todo, project })),
  );
}

const priorityOrder = { high: 0, medium: 1, low: 2 };

function matchesTaskFilters({ todo, project }, filters) {
  const { projectId = "", priority = "", status = "", search = "" } = filters;
  if (projectId && project.id !== projectId) return false;
  if (priority && todo.priority !== priority) return false;
  if (status === "open" && todo.completed) return false;
  if (status === "completed" && !todo.completed) return false;
  return (
    !search ||
    `${todo.title}\n${todo.description || ""}`
      .toLocaleLowerCase()
      .includes(search)
  );
}

export function selectTasks(projects, options = {}, today = localDate()) {
  const {
    view = "today",
    projectId = "",
    query = "",
    priority = "",
    status = "",
    due = "",
    sort = "due",
    day = "",
  } = options;
  const search = query.trim().toLocaleLowerCase();
  const filters = { projectId, priority, status, search };
  const rows = allTasks(projects).filter((row) => {
    const { todo } = row;
    const date = dateStatus(todo.dueDate, false, today);
    if (
      view === "today" &&
      (todo.completed || !["today", "overdue"].includes(date))
    )
      return false;
    if (view === "upcoming" && (todo.completed || date !== "upcoming"))
      return false;
    if (view === "completed" && !todo.completed) return false;
    if (!matchesTaskFilters(row, filters)) return false;
    if (due && date !== due) return false;
    if (day && todo.dueDate !== day) return false;
    return true;
  });
  const compareDue = (a, b) =>
    (isValidDate(a.dueDate) ? a.dueDate : "9999-99-99").localeCompare(
      isValidDate(b.dueDate) ? b.dueDate : "9999-99-99",
    );
  return rows.sort((a, b) => {
    if (sort === "priority")
      return (
        (priorityOrder[a.todo.priority] ?? 1) -
          (priorityOrder[b.todo.priority] ?? 1) || compareDue(a.todo, b.todo)
      );
    if (sort === "title") return a.todo.title.localeCompare(b.todo.title);
    if (sort === "created") return 0;
    return compareDue(a.todo, b.todo);
  });
}

export function monthGrid(
  projects,
  monthIso,
  options = {},
  today = localDate(),
) {
  const [year, month] = parseMonthIso(monthIso, today);
  const monthKey = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
  const { projectId = "", query = "", priority = "", status = "" } = options;
  const filters = {
    projectId,
    priority,
    status,
    search: query.trim().toLocaleLowerCase(),
  };

  const byDate = new Map();
  for (const row of allTasks(projects)) {
    const due = row.todo.dueDate;
    if (!isValidDate(due)) continue;
    if (!matchesTaskFilters(row, filters)) continue;
    let bucket = byDate.get(due);
    if (!bucket) {
      bucket = { open: [], done: [] };
      byDate.set(due, bucket);
    }
    if (row.todo.completed) bucket.done.push(row);
    else bucket.open.push(row);
  }
  for (const bucket of byDate.values()) {
    if (bucket.open.length > 1) {
      bucket.open.sort(
        (a, b) =>
          (priorityOrder[a.todo.priority] ?? 1) -
          (priorityOrder[b.todo.priority] ?? 1),
      );
    }
  }

  const first = new Date(0);
  first.setFullYear(year, month - 1, 1);
  first.setHours(12, 0, 0, 0);
  const last = new Date(0);
  last.setFullYear(year, month, 0);
  last.setHours(12, 0, 0, 0);
  const lastIso = localDate(last);

  const cursor = new Date(first);
  cursor.setDate(first.getDate() - first.getDay());
  cursor.setHours(12, 0, 0, 0);

  const weeks = [];
  while (localDate(cursor) <= lastIso) {
    const week = [];
    for (let dayIndex = 0; dayIndex < 7; dayIndex++) {
      const iso = localDate(cursor);
      const bucket = byDate.get(iso);
      week.push({
        date: iso,
        inMonth: iso.startsWith(`${monthKey}-`),
        isToday: iso === today,
        open: bucket ? bucket.open : [],
        done: bucket ? bucket.done : [],
      });
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(12, 0, 0, 0);
    }
    weeks.push(week);
  }

  return { month: monthKey, weeks };
}

export function sevenDays(projects, todayDate = new Date()) {
  const tasks = allTasks(projects).filter(({ todo }) => !todo.completed);
  const today = localDate(todayDate);
  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(todayDate);
    date.setHours(12, 0, 0, 0);
    date.setDate(date.getDate() + index);
    const iso = localDate(date);
    return {
      date: iso,
      label: date.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
      }),
      day: date.toLocaleDateString(undefined, { weekday: "short" }),
      count: tasks.filter(({ todo }) => todo.dueDate === iso).length,
      overdue:
        index === 0
          ? tasks.filter(
              ({ todo }) =>
                dateStatus(todo.dueDate, false, today) === "overdue",
            ).length
          : 0,
    };
  });
}
