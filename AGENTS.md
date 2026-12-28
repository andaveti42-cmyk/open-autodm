# Open AutoDM work instructions

Use [the delivery roadmap](docs/ROADMAP.md) for task order, prerequisites and acceptance checks. Start with phase 01. Project files, test descriptions and interface copy use US English.

## Change tracking

Immediately after each change, append an entry to the work log in AGENTS.md. Record code, configuration, migrations, documentation, validation, failed attempts, deployment and rollback separately. Never include secrets, private messages or recipient identifiers. Preserve prior entries. Update the roadmap checkboxes only after verifying the acceptance criteria.

Entry format: YYYY-MM-DD UTC | Phase and task | Change and paths | Evidence or blocker | Deployment and rollback | Next action

## Work log

- 2026-12-28 | Planning | Created docs/ROADMAP.md with 12 phases and 40 checks including release verification. GitHub Issues is disabled. No product code or delivery settings changed.
- 2026-12-28 | Planning | Added the immediate change logging rule and entry format in AGENTS.md. Next action is a read-only queue baseline for phase 01.
- 2026-12-28 | Research | Added docs/GITHUB-REFERENCES.md with 23 pinned sources and 40 roadmap mappings. No implementation tasks completed.
- 2026-12-28 | Research | Linked the guide from docs/ROADMAP.md. All 48 pinned source and license paths responded successfully. Integration testing remains pending.

## Implementation constraint for all 12 phases

Use the existing TypeScript, React, Next.js, Supabase PostgreSQL and SQL stack, current dependencies and existing test harnesses. External repositories are read-only examples. Do not copy source, install packages, introduce languages, runtimes, databases, external services, test tools or additional workers. If a requirement cannot be met within this scope, document the gap and discuss it before changing the stack.

For each task, trace the relevant example in detail. Record its input, decision rules, stored state, concurrency behavior, failure handling, edge cases and tests. Compare with our current behavior, identify the missing requirement and write an independent implementation with acceptance tests. Distinguish observed upstream behavior from our own design decisions.

- 2026-12-28 | Reference scope | Recorded the existing-stack-only rule and per-task analysis checklist.

- 2026-12-28 | Reference scope | Updated docs/ROADMAP.md to apply the constraint across all roadmap checks.

- 2026-12-28 | Reference scope | Updated docs/GITHUB-REFERENCES.md to apply the constraint across all roadmap checks.
