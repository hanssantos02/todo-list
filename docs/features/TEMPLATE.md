# FNNN · Feature title

## Brief

User-visible outcome, backlog row, tier (T1–T3), dependencies and starting status.

## Astra plan

- Scope and exclusions
- Current repository observations and affected files
- Entry point, data contracts and failure behavior
- Numbered acceptance criteria (AC1, AC2, …)
- Fixture, commands, expected results and observable demo
- Decisions, assumptions and any unresolved dependency

## Implementation handoff (Neon, or Sol/Sonnet for T1)

Record the comparison baseline (Git revision plus pre-existing changes, or starting file inventory), changed paths and exact reproduction commands. For each criterion, give the observed result and artifact location. Distinguish mock, fixture and live results. Update after each repair.

## Astra review log

For each round record reviewed revision or working-tree changes, independent checks, criterion-by-criterion verdict and evidence. Give each finding an ID and a reproducible failure. Record the overall verdict, next owner and any required recheck. Preserve previous rounds.

## Handoff

Current status, next role and one concrete action. Mirror these in docs/STATUS.md.
