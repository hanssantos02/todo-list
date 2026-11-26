import {
  allTasks,
  dateStatus,
  fullDate,
  localDate,
  prettyDate,
  sevenDays,
} from "./views.js";

export function el(tag, className = "", text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
const paths = {
  plus: "M12 5v14M5 12h14",
  check: "m5 12 4 4L19 6",
  arrow: "M4 12h15m-5-5 5 5-5 5",
  chevron: "m7 10 5 5 5-5",
  close: "m6 6 12 12M6 18 18 6",
  menu: "M4 6h16M4 12h16M4 18h16",
  today:
    "M12 3v2m0 14v2M3 12h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z",
  upcoming:
    "M7 3v4m10-4v4M4 10h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm3 9h3m-3 3h6",
  calendar:
    "M7 3v4m10-4v4M4 9h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm3 8h.01M12 13h.01M16 13h.01M8 17h.01M12 17h.01M16 17h.01",
  all: "M8 6h12M8 12h12M8 18h12M3 6h.01M3 12h.01M3 18h.01",
  completed: "m8 12 3 3 5-6M21 12a9 9 0 1 1-9-9",
  settings: "M4 7h16M4 17h16M9 4v6m6 4v6",
  search: "m16 16 5 5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z",
  filter: "M4 6h16M7 12h10m-7 6h4",
  edit: "m15 5 4 4M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15v5Z",
  trash: "M4 6h16M9 3h6M7 6l1 14h8l1-14M10 10v6m4-6v6",
  focus: "M8 3H3v5m13-5h5v5M3 16v5h5m8 0h5v-5M9 12h6m-3-3v6",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
  upload: "M12 15V3m-5 5 5-5 5 5M4 16v5h16v-5",
  lock: "M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5V11Zm7 4v2",
  brand: "M5 3h14v18H5V3Zm4 5h6m-6 4h6m-6 4h3",
  image:
    "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm4.5 5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM21 15l-5-5-6 6-3-3-4 4",
};
export function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [key, value] of Object.entries({
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.5",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  }))
    svg.setAttribute(key, value);
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[name] || paths.plus);
  svg.append(path);
  return svg;
}
export function actionButton(
  action,
  label,
  iconName,
  className = "button quiet",
) {
  const button = el("button", className);
  button.type = "button";
  button.dataset.action = action;
  button.setAttribute("aria-label", label);
  if (iconName) button.append(icon(iconName));
  return button;
}
export function hydrateIcons(root = document) {
  root
    .querySelectorAll("[data-icon]")
    .forEach((node) => node.replaceWith(icon(node.dataset.icon)));
  root.querySelectorAll("[data-close]").forEach((node) => {
    if (node.classList.contains("icon-button"))
      node.replaceChildren(icon("close"));
  });
  root
    .querySelector('[data-action="navigation"]')
    ?.replaceChildren(icon("menu"));
  root
    .querySelector('[data-action="delete-project"]')
    ?.replaceChildren(icon("trash"));
  root.querySelector("#dismiss-toast")?.replaceChildren(icon("close"));
}
export function fillProjects(select, projects, selected = "", all = false) {
  select.replaceChildren();
  if (all) {
    const option = el("option", "", "All projects");
    option.value = "";
    select.append(option);
  }
  projects.forEach((project) => {
    const option = el("option", "", project.name);
    option.value = project.id;
    select.append(option);
  });
  select.value = projects.some((project) => project.id === selected)
    ? selected
    : all
      ? ""
      : projects[0]?.id || "";
}
export function renderNavigation(container, projects, state, now = new Date()) {
  const content = el("div", "sidebar-content");
  const brand = el("div", "brand");
  const brandText = el("div");
  brandText.append(
    el("div", "brand-name", "Ledger"),
    el("div", "brand-subtitle", "A QUIET TODO"),
  );
  brand.append(icon("brand"), brandText);
  content.append(brand);
  const nav = el("nav", "sidebar-nav");
  nav.setAttribute("aria-label", "Smart views");
  const rows = allTasks(projects);
  const viewCounts = {
    today: rows.filter(({ todo }) =>
      ["today", "overdue"].includes(
        dateStatus(todo.dueDate, todo.completed, localDate(now)),
      ),
    ).length,
    upcoming: rows.filter(
      ({ todo }) =>
        dateStatus(todo.dueDate, todo.completed, localDate(now)) === "upcoming",
    ).length,
    all: rows.length,
    completed: rows.filter(({ todo }) => todo.completed).length,
  };
  for (const [view, label] of Object.entries({
    today: "Today",
    upcoming: "Upcoming",
    calendar: "Calendar",
    all: "All Tasks",
    completed: "Completed",
  })) {
    const button = actionButton("view", label, view, "nav-link");
    button.dataset.view = view;
    if (state.view === view && (view === "calendar" || !state.day))
      button.setAttribute("aria-current", "page");
    button.append(el("span", "", label));
    if (Object.hasOwn(viewCounts, view))
      button.append(el("span", "nav-count", String(viewCounts[view])));
    nav.append(button);
  }
  content.append(nav);
  const section = el("section", "projects-section");
  const header = el("div", "projects-header");
  header.append(
    el("h2", "", "Projects"),
    actionButton("create-project", "Create project", "plus", "icon-button"),
  );
  const projectNav = el("nav", "projects-list");
  projectNav.setAttribute("aria-label", "Projects");
  projects.forEach((project) => {
    const button = actionButton("project", project.name, null, "project-link");
    button.dataset.projectId = project.id;
    if (state.view === "project" && state.projectId === project.id)
      button.setAttribute("aria-current", "page");
    button.append(
      el("span", "project-dot"),
      el("span", "project-name", project.name),
      el(
        "span",
        "nav-count",
        String(project.todos.filter((todo) => !todo.completed).length),
      ),
    );
    projectNav.append(button);
  });
  section.append(header, projectNav);
  content.append(section);
  const bottom = el("div", "sidebar-bottom");
  const settings = actionButton(
    "settings",
    "Settings & backup",
    "settings",
    "nav-link",
  );
  settings.append(el("span", "", "Settings & backup"));
  const footnote = el("p", "sidebar-footnote");
  footnote.append(
    icon("lock"),
    document.createTextNode("Kept on this device. Yours alone."),
  );
  bottom.append(settings, footnote);
  content.append(bottom);
  container.replaceChildren(content);
}
export function renderBrief(container, projects, now = new Date()) {
  const rows = allTasks(projects),
    today = localDate(now);
  const due = rows.filter(
    ({ todo }) => !todo.completed && todo.dueDate === today,
  ).length;
  const overdue = rows.filter(
    ({ todo }) =>
      dateStatus(todo.dueDate, todo.completed, localDate(now)) === "overdue",
  ).length;
  const completed = rows.filter(({ todo }) => todo.completed).length;
  const hour = now.getHours();
  container.replaceChildren(
    el(
      "h2",
      "",
      `Good ${hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening"}. Here’s your day.`,
    ),
  );
  const counts = el("p", "brief-counts");
  for (const [count, label, cls] of [
    [due, "due today", ""],
    [overdue, "overdue", overdue ? "overdue-count" : ""],
    [completed, "completed in your ledger", ""],
  ]) {
    const part = el("span", cls);
    part.append(
      el("strong", "", String(count)),
      document.createTextNode(` ${label}`),
    );
    counts.append(part);
  }
  container.append(counts);
}
export function renderWeek(container, range, projects, selected, start, now) {
  const days = sevenDays(projects, start);
  const end = new Date(start);
  end.setHours(12, 0, 0, 0);
  end.setDate(end.getDate() + days.length - 1);
  const formatter = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const label = formatter.formatRange(start, end);
  if (range.textContent !== label) range.textContent = label;

  const focusedDay = container.contains(document.activeElement)
    ? document.activeElement.dataset.day
    : null;
  const today = localDate(now);
  container.replaceChildren();
  days.forEach((day) => {
    const button = actionButton(
      "day",
      `${day.label}: ${day.count} open task${day.count === 1 ? "" : "s"}`,
      null,
      "week-day",
    );
    button.dataset.day = day.date;
    button.classList.toggle("is-today", day.date === today);
    button.classList.toggle("is-selected", day.date === selected);
    button.setAttribute("aria-pressed", String(day.date === selected));
    if (day.date === today) button.setAttribute("aria-current", "date");
    const numeral = Number(day.date.slice(-2));
    button.append(
      el("span", "", day.day),
      el("strong", "", String(numeral)),
      el(
        "span",
        "day-count",
        `${day.count} ${day.count === 1 ? "task" : "tasks"}`,
      ),
    );
    container.append(button);
    if (day.date === focusedDay) button.focus({ preventScroll: true });
  });
}

const calendarWeekdays = [
  ["Sun", "Sunday"],
  ["Mon", "Monday"],
  ["Tue", "Tuesday"],
  ["Wed", "Wednesday"],
  ["Thu", "Thursday"],
  ["Fri", "Friday"],
  ["Sat", "Saturday"],
];

export function renderCalendar(
  container,
  grid,
  selected = "",
  { compact = false, activeDay = "" } = {},
) {
  const focusedDay = container.contains(document.activeElement)
    ? document.activeElement.dataset.day
    : null;
  const cells = grid.weeks.flat();
  const hasDate = (iso) => Boolean(iso) && cells.some((c) => c.date === iso);
  const tabStop = hasDate(activeDay)
    ? activeDay
    : hasDate(selected)
      ? selected
      : cells.find((c) => c.isToday)?.date ||
        cells.find((c) => c.inMonth)?.date ||
        cells[0]?.date ||
        "";

  const table = el("table", `calendar-table${compact ? " is-compact" : ""}`);
  const thead = el("thead");
  const headRow = el("tr");
  for (const [short, full] of calendarWeekdays) {
    const th = el("th");
    th.scope = "col";
    const abbr = el("abbr", "", short);
    abbr.title = full;
    th.append(abbr);
    headRow.append(th);
  }
  thead.append(headRow);

  const tbody = el("tbody");
  for (const week of grid.weeks) {
    const tr = el("tr");
    for (const cell of week) {
      const td = el("td", cell.inMonth ? "calendar-cell" : "calendar-cell is-outside");
      const openCount = cell.open.length;
      const doneCount = cell.done.length;
      const total = openCount + doneCount;
      const summary =
        total === 0 ? "no tasks" : `${openCount} open, ${doneCount} done`;
      const button = actionButton(
        "calendar-day",
        `${fullDate(cell.date)}: ${summary}`,
        null,
        "calendar-day",
      );
      button.dataset.day = cell.date;
      button.tabIndex = cell.date === tabStop ? 0 : -1;
      button.classList.toggle("is-outside", !cell.inMonth);
      button.classList.toggle("is-today", cell.isToday);
      button.classList.toggle("is-selected", cell.date === selected);
      button.setAttribute("aria-pressed", String(cell.date === selected));
      if (cell.isToday) button.setAttribute("aria-current", "date");

      const numeral = el(
        "span",
        "calendar-numeral",
        String(Number(cell.date.slice(-2))),
      );
      numeral.setAttribute("aria-hidden", "true");
      button.append(numeral);

      if (total > 0) {
        const brief = el("span", "calendar-brief");
        brief.setAttribute("aria-hidden", "true");
        const allRows = [...cell.open, ...cell.done];
        for (const { todo } of allRows.slice(0, 3)) {
          brief.append(
            el(
              "span",
              `calendar-item${todo.completed ? " is-completed" : ""}`,
              todo.title,
            ),
          );
        }
        if (allRows.length > 3) {
          brief.append(
            el("span", "calendar-more", `+${allRows.length - 3} more`),
          );
        }
        const count = el("span", "calendar-count", String(total));
        count.setAttribute("aria-hidden", "true");
        button.append(brief, count);
      }

      td.append(button);
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
  container.replaceChildren(table);

  if (focusedDay) {
    const next =
      container.querySelector(`[data-day="${focusedDay}"]`) ||
      container.querySelector('[tabindex="0"]');
    next?.focus({ preventScroll: true });
  }
}

export function createThumbButton(
  attachment,
  { index, total, taskId, taskTitle, action = "view-image", getCachedUrl } = {},
) {
  const titleText = taskTitle || "task";
  const altText = `Image ${index + 1} for ${titleText}`;
  const button = el("button", "thumb-button");
  button.type = "button";
  button.dataset.action = action;
  if (taskId) button.dataset.taskId = taskId;
  button.dataset.attachmentId = attachment.id;
  button.dataset.index = String(index);
  button.dataset.alt = altText;
  button.setAttribute(
    "aria-label",
    `View image ${index + 1} of ${total} for ${titleText}`,
  );
  const cached = getCachedUrl?.(attachment.id);
  if (typeof cached === "string" && cached) {
    const img = el("img", "thumb-img");
    img.src = cached;
    img.alt = altText;
    img.loading = "lazy";
    img.decoding = "async";
    button.dataset.thumbState = "loaded";
    button.append(img);
  } else {
    button.dataset.thumbState = "pending";
    const loading = el("span", "thumb-placeholder");
    loading.setAttribute("aria-hidden", "true");
    button.append(loading);
  }
  return button;
}

export function createThumbStrip(
  attachments,
  { taskId, taskTitle, getCachedUrl, className = "thumb-strip" } = {},
) {
  const list = el("ul", className);
  list.setAttribute("aria-label", `Images for ${taskTitle || "task"}`);
  attachments.forEach((attachment, index) => {
    const item = el("li", "thumb-item");
    item.append(
      createThumbButton(attachment, {
        index,
        total: attachments.length,
        taskId,
        taskTitle,
        action: "view-image",
        getCachedUrl,
      }),
    );
    list.append(item);
  });
  return list;
}

export function renderEditorThumbs(
  container,
  draft,
  { taskTitle = "", getCachedUrl } = {},
) {
  container.replaceChildren();
  container.hidden = draft.length === 0;
  draft.forEach((attachment, index) => {
    const item = el("li", "editor-thumb-item");
    const preview = createThumbButton(attachment, {
      index,
      total: draft.length,
      taskTitle,
      action: "view-draft-image",
      getCachedUrl,
    });
    const info = el("div", "editor-thumb-info");
    const name = el("span", "editor-thumb-name", attachment.name || "Image");
    const dims = el(
      "span",
      "small muted editor-thumb-meta",
      `${attachment.width}×${attachment.height}`,
    );
    info.append(name, dims);
    const remove = el("button", "button quiet danger editor-thumb-remove", "Remove");
    remove.type = "button";
    remove.dataset.action = "remove-editor-image";
    remove.dataset.attachmentId = attachment.id;
    remove.setAttribute(
      "aria-label",
      `Remove image ${index + 1}${attachment.name ? `: ${attachment.name}` : ""}`,
    );
    item.append(preview, info, remove);
    container.append(item);
  });
}

export function renderTasks(
  container,
  rows,
  state,
  expanded,
  today = localDate(),
  { getCachedUrl } = {},
) {
  container.replaceChildren();
  if (!rows.length) {
    const empty = el("div", "empty-state");
    const symbol = el("div", "empty-symbol");
    symbol.append(icon("completed"));
    const filtered =
      state.view === "calendar"
        ? Boolean(
            state.query ||
              state.priority ||
              state.status ||
              state.filterProject,
          )
        : Boolean(
            state.query ||
              state.priority ||
              state.status ||
              state.filterProject ||
              state.due ||
              state.day,
          );
    const title = filtered
      ? "Nothing matches. A little room to reset."
      : state.view === "calendar" && state.day
        ? "Nothing due this day."
        : state.view === "today"
          ? "A clear page for today."
          : state.view === "completed"
            ? "Good things take a first step."
            : "A little space for what’s next.";
    const copy = filtered
      ? "Try another search or clear your filters to see more of your ledger."
      : state.view === "calendar" && state.day
        ? "Capture a task above to add it to this day."
        : state.view === "today"
          ? "No tasks due today or overdue. Capture a thought, or find your next step in All Tasks."
          : state.view === "completed"
            ? "Your completed tasks will be kept here. You can reopen them whenever you need."
            : "Add your first task. A title is all you need to begin.";
    const button = actionButton(
      filtered ? "clear-filters" : "new-task",
      filtered ? "Clear filters" : "Add a task",
      filtered ? null : "plus",
      "button secondary",
    );
    button.append(
      document.createTextNode(filtered ? "Clear filters" : "Add a task"),
    );
    empty.append(symbol, el("h2", "", title), el("p", "", copy), button);
    container.append(empty);
    return;
  }
  const groups = new Map();
  rows.forEach((row) => {
    let key = "Entries";
    if (state.view === "today")
      key =
        dateStatus(row.todo.dueDate, false, today) === "overdue"
          ? "Overdue"
          : "Due today";
    else if (state.view === "upcoming" && state.sort === "due")
      key = prettyDate(row.todo.dueDate);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  });
  groups.forEach((items, title) => {
    const section = el("section", "task-group");
    if (
      state.view === "today" ||
      (state.view === "upcoming" && state.sort === "due")
    ) {
      const heading = el(
        "h2",
        `task-group-heading${title === "Overdue" ? " overdue" : ""}`,
        title,
      );
      heading.append(el("span", "", String(items.length)));
      section.append(heading);
    }
    const list = el("ul", "task-list");
    items.forEach(({ todo, project }) => {
      const row = el("li", `task-row${todo.completed ? " is-completed" : ""}`);
      row.dataset.taskId = todo.id;
      const check = actionButton(
        "toggle",
        `${todo.completed ? "Reopen" : "Complete"} ${todo.title}`,
        null,
        "task-check",
      );
      check.setAttribute("aria-pressed", String(todo.completed));
      check.dataset.taskId = todo.id;
      const mark = el("span", "check-mark");
      mark.append(icon("check"));
      check.append(mark);
      const main = el("div", "task-main");
      const titleButton = actionButton(
        "edit",
        `Edit ${todo.title}`,
        null,
        "task-title",
      );
      titleButton.textContent = todo.title;
      titleButton.dataset.taskId = todo.id;
      const meta = el("div", "task-meta");
      const dueState = dateStatus(todo.dueDate, todo.completed, today);
      const due = el("span", dueState === "overdue" ? "overdue" : "");
      due.append(
        icon("upcoming"),
        document.createTextNode(
          `${prettyDate(todo.dueDate)}${dueState === "overdue" ? " · overdue" : dueState === "today" ? " · today" : ""}`,
        ),
      );
      meta.append(
        el("span", "", project.name),
        due,
        el(
          "span",
          `priority priority-${todo.priority}`,
          `${todo.priority} priority`,
        ),
      );
      if (todo.completed) meta.append(el("span", "", "Completed"));
      const attachments = Array.isArray(todo.attachments)
        ? todo.attachments
        : [];
      if (attachments.length > 0) {
        const imgCount = el("span", "task-image-count");
        imgCount.append(
          icon("image"),
          document.createTextNode(
            `${attachments.length} ${attachments.length === 1 ? "image" : "images"}`,
          ),
        );
        meta.append(imgCount);
      }
      main.append(titleButton, meta);
      const actions = el("div", "task-actions");
      const hasNotes = Boolean(todo.description);
      const hasImages = attachments.length > 0;
      const showImagesInline = state.view === "calendar" && hasImages;
      if (hasNotes || (hasImages && !showImagesInline)) {
        const notes = actionButton(
          "notes",
          hasNotes ? "Show notes" : "Show images",
          hasNotes ? "all" : "image",
        );
        notes.dataset.taskId = todo.id;
        notes.setAttribute("aria-expanded", String(expanded.has(todo.id)));
        notes.append(el("span", "action-word", hasNotes ? "Notes" : "Images"));
        actions.append(notes);
      }
      if (!todo.completed) {
        const focus = actionButton("focus", `Focus on ${todo.title}`, "focus");
        focus.dataset.taskId = todo.id;
        focus.append(el("span", "action-word", "Focus"));
        actions.append(focus);
      }
      const edit = actionButton(
        "edit",
        `Edit details for ${todo.title}`,
        "edit",
        "icon-button",
      );
      edit.dataset.taskId = todo.id;
      actions.append(edit);
      row.append(check, main, actions);
      if (expanded.has(todo.id) && hasNotes)
        row.append(el("p", "task-notes", todo.description));
      if (hasImages && (showImagesInline || expanded.has(todo.id))) {
        row.append(
          createThumbStrip(attachments, {
            taskId: todo.id,
            taskTitle: todo.title,
            getCachedUrl,
            className: "thumb-strip task-thumbs",
          }),
        );
      }
      list.append(row);
    });
    section.append(list);
    container.append(section);
  });
}
