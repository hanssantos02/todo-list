# F003 · Month Calendar View Edge Cases & Failure Inputs

Concrete edge cases and failure inputs not explicitly covered by F003's plan ("Failure cases" 1–10 and AC1–AC7), ordered most likely-to-break first.

1. **Calendar View Entry with No Day Selected Causes Undefined Title and Task Dumping**
   - **Input / Steps:** Navigate to Calendar view from sidebar or week strip button when no day is selected (`state.day = ""`).
   - **Expected:** `#view-title` renders "Calendar" (or current Month Year per AC1/AC2), `#view-summary` displays calendar guidance, and Day Details renders a quiet empty state or overview.
   - **Why it breaks:** `src/app.js:200-216` maps `title` and `summary` by `state.view` without a `"calendar"` property, causing `#view-title` and `#view-summary` to render the string `"undefined"`. Furthermore, `selectTasks()` (`src/views.js:48-70`) has no branch for `view === "calendar"`, causing all tasks across all projects and dates to spill into `#tasks`.

2. **Completed Tasks Stripped from Day Details List**
   - **Input / Steps:** In Calendar view, click or press Enter on any day cell that contains completed tasks.
   - **Expected:** Day details list below the grid renders both open and completed tasks (open first by priority, completed struck-through per AC4).
   - **Why it breaks:** `src/app.js:260` explicitly filters `(!state.day || !todo.completed)`. Whenever `state.day` is truthy, this unconditionally strips every completed task from the rendered details list.

3. **`resetFilters()` Destroys Active Calendar Day Selection on "Clear filters"**
   - **Input / Steps:** Select a day in Calendar view, enter a search term with zero matches, and click the "Clear filters" button in the empty state.
   - **Expected:** Search query and filters reset, but the user's selected calendar day remains selected.
   - **Why it breaks:** `src/app.js:168` in `resetFilters()` unconditionally sets `state.day = ""`, unexpectedly deselecting the calendar day and dropping user context back to the unselected state.

4. **PageUp / PageDown JavaScript `Date` Overflow on 29th, 30th, and 31st Days**
   - **Input / Steps:** Focus on March 31 (or Aug 31, Oct 31, Jan 30) and press PageUp (or PageDown from Jan 31).
   - **Expected:** Target date clamps to the last valid day of the target month (e.g. Feb 28 in a common year, Apr 30).
   - **Why it breaks:** Standard JavaScript `Date.prototype.setMonth(month - 1)` automatically rolls over excess days into the following month (e.g., March 31 set to month 1 becomes March 3 in a common year). If target month length is not checked before setting, month paging lands on the wrong month.

5. **`restoreFocus()` Ejects Focus to `#capture-title` When Completing Last Open Task on a Day**
   - **Input / Steps:** In Calendar view using keyboard navigation, toggle complete on the only open task in Day Details (or with `status="open"` filter active).
   - **Expected:** Keyboard focus remains within the calendar grid on the selected day button.
   - **Why it breaks:** `src/app.js:98-99` looks for a matching `[data-task-id]` button; when the task changes state or is filtered out, `replacement` is undefined and it hard-falls back to `$("#capture-title").focus()`, ejecting focus to the top capture bar.

6. **Missing `event.preventDefault()` on Grid Keyboard Navigation Induces Page Scroll**
   - **Input / Steps:** Focus a day button in the calendar grid and press `ArrowUp`, `ArrowDown`, `Home`, `End`, `PageUp`, or `PageDown`.
   - **Expected:** Roving focus navigates cells and pages months without scrolling the browser window.
   - **Why it breaks:** `src/app.js:624-655` global keydown handler does not intercept arrow/page/home/end keys. Without `event.preventDefault()` inside the grid's keydown handler, the browser fires native page scrolling simultaneously with roving focus movement.

7. **Roving Tabindex Traps Keyboard if `tabindex="0"` Only Targets `isToday` in Non-Current Months**
   - **Input / Steps:** Page the calendar to a month that does not contain today's date (or where today is not selected) and Tab into the grid.
   - **Expected:** Exactly one day button (e.g. the 1st of the month or previously focused cell) has `tabindex="0"`, allowing Tab focus into the grid.
   - **Why it breaks:** If roving tabindex assigns `tabindex="0"` dynamically based on `day.isToday || day.date === selected`, both evaluate to false in unselected past/future months, leaving all 35–42 day buttons with `tabindex="-1"` and stranding keyboard focus outside the grid.

8. **`#capture-date` Fails to Default to Today on Fresh Calendar Entry**
   - **Input / Steps:** Open Calendar view directly from the sidebar without selecting a specific day, then submit `#capture-form`.
   - **Expected:** Task is created with `dueDate` defaulted to today's date per Plan line 19.
   - **Why it breaks:** `src/app.js:182` sets `$("#capture-date").value = view === "today" ? localDate(now()) : ""` during `navigate()`, leaving `#capture-date` empty (`""`) when entering `calendar` view, causing newly captured tasks to be undated.

9. **Deleting a Filtered Project Leaves `filterProject` Orphaned and Permanently Blanks the Calendar**
   - **Input / Steps:** In Calendar view, filter by Project A, then delete Project A via the project dialog.
   - **Expected:** Calendar recovers by resetting `filterProject` to empty (`""`) and displays remaining projects.
   - **Why it breaks:** `src/app.js:196-197` validates and reassigns `state.projectId`, but does not inspect or clean up `state.filterProject`. If `state.filterProject` holds a deleted project's ID, `selectTasks` (`src/views.js:58`) filters out every task in the ledger, blanking all day briefs and details.

10. **`#filter-due` Remains Inactive or Stale Across View Navigation**
    - **Input / Steps:** Select a due-date filter in All Tasks view, navigate to Calendar view, then navigate back to All Tasks.
    - **Expected:** The due filter is disabled with a visible reason in Calendar view (AC3), and cleanly re-enabled when navigating back to All Tasks.
    - **Why it breaks:** `src/app.js:175-190` (`navigate`) resets filter values but does not toggle `#filter-due.disabled` state or restore its `<label>` text, leaving it permanently disabled or active when switching between views.

11. **UTC Midnight Parsing Shifts Grid Weekday Calculation in Negative UTC Offsets**
    - **Input / Steps:** Run `monthGrid` with `monthIso = "2026-11"` in a Western hemisphere timezone (e.g. `TZ=America/Los_Angeles`).
    - **Expected:** November 1, 2026 falls on Sunday (column 0).
    - **Why it breaks:** If `monthGrid` initializes month boundaries using `new Date("YYYY-MM-01")`, standard ISO 8601 string parsing treats it as UTC midnight, resolving to 16:00 on the previous day in UTC-8, shifting `getDay()` to Saturday (column 6).

12. **Undo (`Ctrl+Z`) in Calendar View Disrupts Day Details Keyboard Workflow**
    - **Input / Steps:** In Calendar view, select a day, edit or toggle a task in Day Details, and press `Ctrl+Z` to undo.
    - **Expected:** The mutation is reverted, grid briefs and details refresh, and focus remains within Day Details or the calendar grid.
    - **Why it breaks:** `src/app.js:325` hardcodes `$("#capture-title").focus()` inside `undo()`, jarringly jumping focus to the top input field instead of preserving the user's position in Day Details or the calendar grid.

13. **Midnight Rollover With Existing Selection Leaves Stale Off-Grid `state.day`**
    - **Input / Steps:** While viewing the current month (`calendarMonth = null`), select an early date in the month (e.g. October 10), and allow midnight rollover into the next month.
    - **Expected:** Grid advances to the new month per AC7, and selection either safely deselects or handles off-grid selected date without breaking roving tabindex focus.
    - **Why it breaks:** `src/app.js:729-743` calls `draw()` on day change. If `calendarMonth` is null, the grid renders the new month where `state.day` is no longer a rendered cell. Any roving focus method attempting `document.querySelector(`[data-day="${state.day}"]`).focus()` will throw a `TypeError: Cannot read properties of null`.

14. **HTML Table Without `table-layout: fixed` Induces Horizontal Scroll at 375px**
    - **Input / Steps:** Render the calendar table in a mobile viewport at 375px width (343px available inner workspace).
    - **Expected:** All 7 weekday columns fit within 343px with no horizontal scrolling on the page (AC6).
    - **Why it breaks (UNCONFIRMED):** Standard HTML `<table>` elements with `<th scope="col">` auto-size column widths based on contents. Without `table-layout: fixed; width: 100%` and truncated/abbreviated weekday header styling, 7 columns easily exceed 343px, inducing horizontal overflow on `#main`.

15. **Silent Task Invisibility When Adding a Task Due Outside the Displayed Calendar Month**
    - **Input / Steps:** In Calendar view displaying November 2026, add a task via Quick Capture with `dueDate` explicitly set to January 2027.
    - **Expected:** Toast notification informs the user that the task was added outside the current calendar view (matching behavior of `today` / `upcoming` views in `src/app.js:494-498`).
    - **Why it breaks:** `src/app.js:488-499` evaluates visibility only for `today` and `upcoming` views. For `calendar` view, it fails to check if `todo.dueDate` matches `calendarMonth`, remaining completely silent even though the task is invisible in the current grid.
