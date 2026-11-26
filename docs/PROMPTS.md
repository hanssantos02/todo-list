# Reusable Codex handoffs

Choose the specified model before sending a role prompt (Astra plans and reviews; Neon implements; Sol or Sonnet implement T1 tickets). Every prompt reads the active feature from [STATUS](STATUS.md), so you can reuse it without replacing IDs.

## Astra · plan

```text
Act as the Astra planner. Read AGENTS.md, the project state, product brief, backlog and active ticket. Inspect the repository and the feature's dependencies. Create the ticket from the template if it is new. Define the user-visible outcome, scope, numbered acceptance criteria, interfaces, failure behavior, affected files and verification commands. Include a small runnable demonstration. Record assumptions and mark PLANNED when the implementer can build it. Leave the application code to the implementer. Update the project state and give the implementer handoff.
```

## Implementer · execute or fix

```text
Act as the implementer. Read AGENTS.md, the project state and active ticket. Implement the planned feature through the normal user entry point. If Astra requested changes, fix the open findings and identify each by ID. Record the baseline and changed paths, run the planned checks, and capture results and reproducible artifact paths. Call out fixture use and any external or manual checks still pending. Update the ticket and project state and hand the actual implementation to Astra for review.
```

## Astra · review

```text
Act as the Astra reviewer. Read AGENTS.md, the active ticket and product brief. Compare the real implementation with the plan and inspect affected callers, including new or untracked files. Run your own acceptance checks and examine the running app at 375px and desktop where relevant. Map each criterion to evidence and distinguish observed results from unverified claims. Record PASS, CHANGES_REQUESTED or BLOCKED with a reason. For each defect give an ID, location, reproduction and expected result. Send fixes to the implementer and re-review the revised work. On PASS mark DONE and advance STATUS to the next eligible Astra planning task.
```

## Optional dispatcher for a runner with explicit model routing

```text
Read AGENTS.md and docs/STATUS.md. Resume the active feature at its recorded stage. Assign a distinct Astra planning run, implementation run and Astra review run for every feature according to the lifecycle. Use the shared ticket for all handoffs. Route requested fixes to the implementer and back to Astra until accepted. After PASS, continue with the next eligible feature. Honor the runtime's available model routing. If it cannot select the required next model, persist progress and return that model's handoff prompt for the operator. Never record a model run, verification result or review that did not occur.
```
