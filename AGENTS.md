# Instructions for AI workers

Ledger is a vanilla JS + Webpack todo app (see `PRODUCT.md`, `DESIGN.md`, `README.md`). It is being extended for a streamer who uses it daily on PC and phone. Deliver one feature at a time. Every feature goes through **Astra plans → implementer builds (Neon; Sol or Sonnet for T1) → a fresh reviewer checks**. A requested change goes back to the implementer and returns for a fresh review.

## On opening the repository

1. Read [the project state](docs/STATUS.md), [the backlog](docs/FEATURES.md), `PRODUCT.md` and `DESIGN.md`. Inspect the actual code and working tree before assuming anything.
2. Use the active feature in STATUS. Its ticket is `docs/features/FNNN.md`, created by the planner from [the template](docs/features/TEMPLATE.md).
3. Act only in the role your brief assigns. Preserve unrelated work. Never put keys or tokens in files; never deploy (`npm run deploy`), push, or create accounts — those need Hans's approval through the Chief.

## Feature lifecycle

| Status | Owner | Action | Next |
|---|---|---|---|
| READY | Planner (Astra) | Check dependencies, inspect repo, write scope, design, failure cases, numbered acceptance criteria and verification commands into the ticket. | PLANNED |
| PLANNED / IMPLEMENTING | Implementer | Record the baseline revision, implement through the real UI, add tests, run checks, record evidence per criterion. | IN_REVIEW |
| IN_REVIEW | Fresh reviewer | Inspect the actual diff, rerun checks, map every criterion to evidence, findings with IDs. Only this step marks DONE. | DONE / CHANGES_REQUESTED |
| CHANGES_REQUESTED | Implementer | Fix findings by ID, rerun affected checks. | IN_REVIEW |
| BLOCKED | Owner of the interrupted stage | Record the missing dependency and what resumes it. | Recorded stage |

Standing checks for every feature: `npm test`, `npm run test:tz`, `npm run build` (no warnings). Keep existing data compatible: the `todo-projects` localStorage key, project/task IDs and `project.todos` arrays must still load. Every new UI works at 375px and in every theme, with keyboard and touch.

At every handoff update the ticket and STATUS in the same change: feature ID, stage, next role, next action.
