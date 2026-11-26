# Feature backlog (streamer edition)

Requested 2026-11-26 by Hans for a streamer friend. Build order = reading order. Each row gets its own ticket, build and independent review. Tiers follow the office routing (T1 routine, T2 substantial, T3 critical).

| ID | Feature · tier · dependencies | Demonstration for review |
|---|---|---|
| F001 | **Theme picker with a Pink theme.** T1. No deps. Replace the Light/Dark/System select with a visible picker (swatches) and add a designed Pink theme (soft pink paper, deeper pink actions, readable AA contrast). Stored locally like today; applied before first paint. | Pick Pink, reload: still Pink. Every screen (list, dialogs, drawer, Focus, toasts) is pink with AA contrast. Light/Dark/System unchanged. |
| F002 | **Arrows on the seven-day strip.** T1. No deps. Small ‹ › buttons at the sides of the strip (Hans's sketch) move the strip a week back/forward; a way back to today. Selecting a day still filters to that date. | Click › twice, pick a day two weeks out, see its tasks; ‹ returns; Today resets. Keyboard and 375px work. |
| F003 | **Month calendar view.** T2. After F002. A Calendar button opens a month grid (like the paper planner sketch): ‹ › months, today marked, each day shows a brief of its tasks (short titles, "+N more"). Clicking a day opens that day's details (full task rows with notes, priority, project, done state, edit). Phone: compact grid with dots/counts, day details below or in a sheet. | Open Calendar, see November tasks on their days, click the 26th, see full details, edit one, back to the month. Undated tasks are not lost (still in All Tasks). |
| F004 | **Image attachments on tasks.** T2. After F003 (shows thumbnails there). Paste (Ctrl+V), drop or pick images in the task editor; thumbnails on the row and in day details; tap to view full size; remove an image. Images resized/compressed and stored in IndexedDB (not localStorage), referenced from the task by attachment ID so F005 can sync them. Backup export/import includes them. | Paste a screenshot into a task, reload, still there; export → import on a clean profile restores it. A huge image is shrunk, a non-image is refused with a message. |
| F005 | **Sign in and sync between PC and phone.** T3. After F004. Hans chose (2026-11-26): sign-in + cloud on **Supabase free tier** (Google or email-link sign-in; Postgres with row-level security; private Storage bucket for images). App stays local-first and works offline; when signed in, changes sync both ways. First sign-in uploads the existing local ledger without loss. Hosted on GitHub Pages. Needs Hans to create the Supabase project (office approval) before live checks. | Sign in on PC and on phone; a task added or an image pasted on one appears on the other; offline edits sync on reconnect; another account sees nothing (RLS check); signing out keeps a local copy. |

## Release

Publishing to GitHub Pages (`npm run deploy`) is a public action: the Chief asks Hans before each deploy.

## Adding work

The planner assigns the next unused ID, records dependencies and a demonstration. Fixes needed to pass a feature stay in its ticket.
