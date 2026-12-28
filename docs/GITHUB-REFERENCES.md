# Open AutoDM · GitHub reference guide

## Implementation constraint for all 12 phases

Use the existing TypeScript, React, Next.js, Supabase PostgreSQL and SQL stack, current dependencies and existing test harnesses. External repositories are read-only examples. Do not copy source, install packages, introduce languages, runtimes, databases, external services, test tools or additional workers. If a requirement cannot be met within this scope, document the gap and discuss it before changing the stack.

For each task, trace the relevant example in detail. Record its input, decision rules, stored state, concurrency behavior, failure handling, edge cases and tests. Compare with our current behavior, identify the missing requirement and write an independent implementation with acceptance tests. Distinguish observed upstream behavior from our own design decisions.

**Scope** · 23 repository snapshots mapped to all 40 checks in the [roadmap](ROADMAP.md). Baseline 4004493. Research only, no packages installed or services enabled. The snapshots identify source revisions, not recommended package versions.

## First implementation decision

Keep Next.js, React Query, Supabase Postgres, pg_cron and pg_net. Start with a read-only queue baseline. Read the pg-boss and PGMQ lease algorithms and test equivalent failure scenarios against our existing queue. A second worker must never claim production jobs. Preserve one opening per account, media and commenter, recipient opt-outs, human handoff, and the existing delivery reservation.

**First code review** · Compare [OpenReply webhook routing](https://github.com/diwennee/openreply/blob/553bd17c48b1b58d145ad4091377ae1c38e4f320/lib/queue/process-webhook.ts), [the DM worker](https://github.com/diwennee/openreply/blob/553bd17c48b1b58d145ad4091377ae1c38e4f320/lib/queue/dm-worker.ts) and R01 below with `src/lib/automation/processWebhook.ts`, `src/lib/automation/engine.ts`, `src/lib/instagram/delivery.ts` and `supabase/migrations/20261228180000_comment_once.sql`. Simulate a duplicate webhook, two competing claims, a rejected request and a lost acknowledgment. Verify that a second HTTP send cannot follow an uncertain outcome.

[Meta private replies](https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/messaging-api/private-replies/) and [Manychat trigger behavior](https://help.manychat.com/en/articles/17741897-instagram-post-and-reel-comments-trigger) are separate references. The projects below are not evidence of Manychat's internal implementation. No repository establishes the API quota for a particular Instagram account.

## Source catalog

Existing identifies tools already present. Every other entry is for source study only.

| ID | GitHub source | License file | Use | What to review |
|---|---|---|---|---|
| R01 | [diwennee/openreply](https://github.com/diwennee/openreply/blob/553bd17c48b1b58d145ad4091377ae1c38e4f320/lib/queue/comment-delivery.ts) | [MIT](https://github.com/diwennee/openreply/blob/553bd17c48b1b58d145ad4091377ae1c38e4f320/LICENSE) | Study only | Closest product match. Compare comment claims, webhook intake and worker failures. Its Prisma-based persistence differs from our SQL receipts. Never copy a retry loop around a send. |
| R02 | [timgit/pg-boss](https://github.com/timgit/pg-boss/blob/6d6e49e54470d79cdcad552fc68b75478821dd02/src/plans.ts) | [MIT](https://github.com/timgit/pg-boss/blob/6d6e49e54470d79cdcad552fc68b75478821dd02/LICENSE) | Study only | Read SQL plans and worker coordination. Compare with claim_guarded_jobs on paper. Avoid running two consumers. |
| R03 | [pgmq/pgmq](https://github.com/pgmq/pgmq/blob/b15fea91ec1f7f20bfa502d7b9e3f7a80ecf77bc/pgmq-extension/sql/pgmq.sql) | [PostgreSQL](https://github.com/pgmq/pgmq/blob/b15fea91ec1f7f20bfa502d7b9e3f7a80ecf77bc/LICENSE) | Study only | Study visibility timeouts and archive semantics. A queue lease does not guarantee exactly one external HTTP send. |
| R04 | [animir/node-rate-limiter-flexible](https://github.com/animir/node-rate-limiter-flexible/blob/dd34f0d7eafc6a95f79d8e8f8e52bd9a3e417387/lib/RateLimiterPostgres.js) | [ISC](https://github.com/animir/node-rate-limiter-flexible/blob/dd34f0d7eafc6a95f79d8e8f8e52bd9a3e417387/LICENSE.md) | Study only | Test shared counters by account and recipient. Keep counters under the existing database lock. |
| R05 | [connor4312/cockatiel](https://github.com/connor4312/cockatiel/blob/90457f5f066de747f70c3df89d897b23ef11195e/src/CircuitBreakerPolicy.ts) | [MIT](https://github.com/connor4312/cockatiel/blob/90457f5f066de747f70c3df89d897b23ef11195e/LICENSE) | Study only | Use bounded policies for read-only checks. Persist account-wide holds in Postgres, not function memory. |
| R06 | [louislam/uptime-kuma](https://github.com/louislam/uptime-kuma/blob/45eaf9d33836029ea6376b68468a2e744824db23/README.md) | [MIT](https://github.com/louislam/uptime-kuma/blob/45eaf9d33836029ea6376b68468a2e744824db23/LICENSE) | Study only | Monitor an authenticated heartbeat or a minimal redacted health endpoint. Use our existing heartbeat. Do not expose the worker secret. |
| R07 | [open-telemetry/opentelemetry-js](https://github.com/open-telemetry/opentelemetry-js/blob/a1964c49a33c94bad4b89a8639a805c1a8849e7f/README.md) | [Apache-2.0](https://github.com/open-telemetry/opentelemetry-js/blob/a1964c49a33c94bad4b89a8639a805c1a8849e7f/LICENSE) | Study only | Instrument queue age, response class and claim latency. No message bodies, handles, signed URLs or tokens in traces. |
| R08 | [chatwoot/chatwoot](https://github.com/chatwoot/chatwoot/blob/611e861c3cd3b48824a7a69c2e626432bf05899d/app/models/conversation.rb) | [MIT core; enterprise excluded](https://github.com/chatwoot/chatwoot/blob/611e861c3cd3b48824a7a69c2e626432bf05899d/LICENSE) | Study only | Study conversation ownership, assignment and contact labels. Rebuild in tenant-scoped SQL. Exclude enterprise/ and separately licensed content. |
| R09 | [felixmosh/bull-board](https://github.com/felixmosh/bull-board/blob/2aed8e2e7d237f5a55eeca4c603049c344485323/packages/api/src/handlers/pauseQueue.ts) | [MIT](https://github.com/felixmosh/bull-board/blob/2aed8e2e7d237f5a55eeca4c603049c344485323/LICENSE) | Study only | Use the job inspection UI as a design reference. Bull/BullMQ adapters do not directly operate on our Postgres queue. |
| R10 | [TanStack/table](https://github.com/TanStack/table/blob/fd32d8eaf8140fc2c1eba45fa923d50c171a0cf4/examples/react/filters/src/main.tsx) | [MIT](https://github.com/TanStack/table/blob/fd32d8eaf8140fc2c1eba45fa923d50c171a0cf4/LICENSE) | Study only | Use controlled filtering and selection with paginated account-scoped data. Revalidate selected IDs on the server. |
| R11 | [date-fns/tz](https://github.com/date-fns/tz/blob/9f391a0c7c167277c4bcf9f8d185e21b1dbe8944/README.md) | [MIT](https://github.com/date-fns/tz/blob/9f391a0c7c167277c4bcf9f8d185e21b1dbe8944/LICENSE.md) | Study only | Check US daylight-saving boundaries. Store UTC and use IANA zones. Prefer built-in Intl for display alone. |
| R12 | [umami-software/umami](https://github.com/umami-software/umami/blob/71b7be542490e6b7b342e4cf6873af592fbc1833/README.md) | [MIT](https://github.com/umami-software/umami/blob/71b7be542490e6b7b342e4cf6873af592fbc1833/LICENSE) | Study only | Study campaigns and conversion reporting. Use first-party events for clicks and separate site-side instrumentation for visits. |
| R13 | [recharts/recharts](https://github.com/recharts/recharts/blob/ec1ec9948f67d49322214fbc22736fdd436aea84/README.md) | [MIT](https://github.com/recharts/recharts/blob/ec1ec9948f67d49322214fbc22736fdd436aea84/LICENSE) | Study only | Render queue percentiles and reel trends with accessible data tables. Keep aggregation in SQL. |
| R14 | [triggerdotdev/trigger.dev](https://github.com/triggerdotdev/trigger.dev/blob/33ff850594f22d5bb0303c45cc9a5be500c6e039/README.md) | [Apache-2.0](https://github.com/triggerdotdev/trigger.dev/blob/33ff850594f22d5bb0303c45cc9a5be500c6e039/LICENSE) | Study only | Study delayed work and cancellation. Keep reminder ownership and delivery checks in our queue. No additional scheduler. |
| R15 | [growthbook/growthbook](https://github.com/growthbook/growthbook/blob/ab9550a34f94199c3540440f25f7597656173838/packages/sdk-js/src/core.ts) | [MIT outside specified enterprise paths](https://github.com/growthbook/growthbook/blob/ab9550a34f94199c3540440f25f7597656173838/LICENSE) | Study only | Study stable assignment and exposure events. Check the SDK release license and exclude enterprise paths listed in LICENSE. |
| R16 | [xyflow/xyflow](https://github.com/xyflow/xyflow/blob/69efc8ec49fd8521326898377a568ece0870da7b/packages/react/src/container/ReactFlow/index.tsx) | [MIT](https://github.com/xyflow/xyflow/blob/69efc8ec49fd8521326898377a568ece0870da7b/LICENSE) | Existing | Already installed as @xyflow/react. Keep the canvas and separate graph editing from execution. |
| R17 | [statelyai/xstate](https://github.com/statelyai/xstate/blob/6abebb41f7ca584d91a76f7931bb1cff2dd5d869/packages/core/src/createMachine.ts) | [MIT](https://github.com/statelyai/xstate/blob/6abebb41f7ca584d91a76f7931bb1cff2dd5d869/LICENSE) | Study only | Model versioned state transitions. Persist snapshots and enqueue guarded effects rather than sending directly from transitions. |
| R18 | [huggingface/transformers.js](https://github.com/huggingface/transformers.js/blob/4b52543163876c0d3728e9655e1378f8cebbc230/README.md) | [Apache-2.0](https://github.com/huggingface/transformers.js/blob/4b52543163876c0d3728e9655e1378f8cebbc230/LICENSE) | Study only | Study label scoring and abstention. Use synthetic English fixtures without adding a model or runtime. |
| R19 | [promptfoo/promptfoo](https://github.com/promptfoo/promptfoo/blob/15b41af8dd509410adedaa17012ab16168fdcf3a/README.md) | [MIT](https://github.com/promptfoo/promptfoo/blob/15b41af8dd509410adedaa17012ab16168fdcf3a/LICENSE) | Study only | Compare labels against held-out examples and enforce abstention. Use offline fixtures and deny external provider access by default. |
| R20 | [grafana/k6](https://github.com/grafana/k6/blob/fd27353d6ae577dcecb2168ee8756daff04316d8/README.md) | [AGPL-3.0](https://github.com/grafana/k6/blob/fd27353d6ae577dcecb2168ee8756daff04316d8/LICENSE.md) | Study only | Recreate synthetic load scenarios in the existing Node test harness. Never target live recipients. |
| R21 | [microsoft/playwright](https://github.com/microsoft/playwright/blob/854ed017757ddb4c8f064fbc8360e1f6e2c8921e/README.md) | [Apache-2.0](https://github.com/microsoft/playwright/blob/854ed017757ddb4c8f064fbc8360e1f6e2c8921e/LICENSE) | Study only | Exercise the editor, queue controls, confirmation dialogs and projections with mocked requests. |
| R22 | [supabase/pg_net](https://github.com/supabase/pg_net/blob/b05467fb7f6b0be4818eae2da9b0d9216c836222/README.md) | [Apache-2.0](https://github.com/supabase/pg_net/blob/b05467fb7f6b0be4818eae2da9b0d9216c836222/LICENSE) | Existing | Inspect asynchronous HTTP scheduling, timeouts and response lifecycle. Record safe status fields only. |
| R23 | [citusdata/pg_cron](https://github.com/citusdata/pg_cron/blob/5cedfa472ccc83567aa23ec645925ed8489a7797/README.md) | [PostgreSQL](https://github.com/citusdata/pg_cron/blob/5cedfa472ccc83567aa23ec645925ed8489a7797/LICENSE) | Existing | Keep one periodic tick per deployment. Verify job run history and application heartbeat independently. |

## Roadmap crosswalk

Each number follows the checkbox order in ROADMAP.md. R-numbers refer to the source catalog above. The final five checks apply to every phase.

### 01 · Smart Queue 2.0

Measure oldest due job age by reel using read-only SQL before changing scheduling.

1. **R07 · R02** — Record baseline throughput, wait time (median and p95), oldest job age, deadlines, and backlog by account and reel. Never log message bodies or tokens.
2. **R02 · R03** — Distribute work fairly across reels and accounts while preserving per-contact order, interaction priority, and independent account limits.
3. **R10 · R09** — Add search, status/reel filters, wait estimates, cancellation of pending jobs, and reversible pause/resume distinct from emergency stop. Recheck eligibility on resume.
4. **R20 · R21** — Test 1,000 and 10,000 synthetic events, a hot reel, two accounts, worker crashes, and concurrent cancellation. Reconcile all jobs, prevent starvation and duplicate sends, and report expired work.

### 02 · Adaptive rate limits

Prototype in observation mode. The provider’s current endpoint documentation and response headers govern limits, not library defaults.

5. **R04 · R07** — Check current Meta documentation and record actual limits and signals available for each endpoint. Distinguish internal caps from provider limits.
6. **R04 · R05** — Honor Retry-After, account holds and usage signals. Reduce throughput on throttling, recover gradually, and retain a conservative fallback if signals disappear.
7. **R07 · R20** — Review the 10/hour, 30/day, 60-second gap and burst-stop settings against measured demand. Document capacity, rollback values and per-account configuration before changing production.
8. **R05 · R20** — Simulate 429s, missing headers, clock skew and sustained load. Verify no early retry, cross-account slowdown or retry after deadline.

### 03 · Account health

Add a synthetic missed-heartbeat alarm. Test routing with a mock destination.

9. **R06 · R07** — Display connection, permissions, token expiration and refresh, webhook activity, scheduler heartbeat, queue age, error rates and holds separately for each account.
10. **R06 · R23 · R22** — Distinguish an idle account from a broken subscription. Flag stale processing after three missed checks and escalating failure rates.
11. **R06** — Add configurable email or Telegram notifications with deduplication, recovery notices and redaction. Test with a mock destination.
12. **R05 · R21** — Simulate token expiration, provider restriction and worker outage. Show the cause and safe next action. Never clear owner stops automatically.

### 04 · Advanced anti-spam

Run replay and cross-account isolation tests before adding another throttle.

13. **R04 · R01** — Add cross-reel cooldowns, per-recipient frequency caps, exclusions, a scoped blocklist and explicit precedence for STOP and human handoff.
14. **R08 · R18** — Flag suspicious bursts and complaints for review. Provide reason codes and an operator override for false positives.
15. **R01 · R21** — Test emoji-only comments, replies, own comments, repeated events, deleted rules and changes to account scope. Ensure a replay cannot bypass a block or trigger a second public reply.

### 05 · Error recovery center

Build a read-only failed-job view first. Never requeue accepted or uncertain sends.

16. **R01 · R05** — Separate retryable checks, explicit rejections, unknown outcomes, permanent failures and expired jobs. Show attempt history, next retry and sanitized reasons.
17. **R09 · R10** — Add a filtered failure view, individual and bulk retry previews, eligibility checks, confirmation and an audit trail. Revalidate inside the transaction.
18. **R01 · R05 · R20** — Simulate provider timeouts, lost acknowledgments, expired credentials, policy errors and retry exhaustion. Never resend an accepted or uncertain delivery automatically. Never replay a successful DM to recover a failed public reply.

### 06 · Reel management

Test permission changes and missing covers on a paginated mock data set.

19. **R01 · R10** — Show the correct cover, caption, publication date, permalink and available engagement data. Refresh expired covers and label all-post previews.
20. **R10 · R11** — Add search, bulk selection, multiple reels per rule, draft duplication, templates, activation schedules and destination editing without resetting receipts.
21. **R01 · R21** — Detect deleted media and overlapping rules. Preview the winning rule before activation. Verify exactly one applicable rule per comment and no cross-account changes.

### 07 · Advanced analytics

Define denominators and attribution windows before drawing charts.

22. **R07 · R12** — Count received comments, unique people, suppressed repeats, accepted DMs, confirmed public replies, failures, pending jobs and latency by reel and account. Separate accepted from delivered and read.
23. **R12** — Track unique link clicks, define CTR denominators, support UTM parameters and distinguish clicks from measured site visits.
24. **R11 · R13** — Add daily, weekly and monthly reports, reel rankings, account comparisons, US time zones and export. Reconcile with fixtures including retries, DST and zero denominators.

### 08 · Smart follow-up

Lock reminder eligibility at send time. No interaction means no follow-up.

25. **R13** — Allow one configurable reminder per eligible recipient and link. Require a qualifying interaction and an open messaging window. A website click alone does not grant permission.
26. **R13 · R17** — Cancel on click, opt-out, human takeover, rule deactivation or expiration. Test simultaneous clicks and sends, and keep reminders off until configured.

### 09 · CRM and segmentation

Define retention, ownership and deletion behavior before adding tags.

27. **R08 · R10** — Add tags, segments, returning-reader and VIP criteria, contact preferences and a history of source reels, messages and measured clicks. Do not infer reading from a click.
28. **R08 · R17** — Support timed or indefinite human takeover and explicit resume. Test tenant isolation, opt-outs, retention and deletion.

### 10 · A/B testing

Keep assignment stable across retries. Record exposure only once.

29. **R15** — Assign stable variants per contact and campaign. Support DM copy and button variants with exposure counts and comparable attribution windows.
30. **R15 · R21** — Verify allocation, replay stability, no extra messages, minimum sample criteria and safe rollback to a control.

### 11 · Flow Builder runtime

Start with a simulator. Persist a graph version and check every outbound transition.

31. **R16 · R17** — Add versioned publishing, simulation, conditional routing, follow checks, delays, message cards, story-part linking and handoff.
32. **R17 · R21** — Map every send to the guarded queue. Reject loops and invalid windows. Test version rollback, paused flows and coexistence with linear rules.

### 12 · AI comment classification

Start in shadow mode. Do not give the classifier send permissions.

33. **R18 · R19** — Define English labels for story requests, questions, complaints, suspicious content and uncertain intent. Minimize data sent to any model.
34. **R19 · R18** — Evaluate on labeled synthetic examples in shadow mode. Report false positives, false negatives, latency and cost. Route uncertain cases to review.
35. **R19** — Test malicious comment text and provider outages. Classification cannot override opt-outs, send limits or approved destinations.

### Release checklist for each phase

These are process checks. The linked tools supply evidence, not release authorization.

36. **R02 · R03** — Record baseline, implementation scope, migration order and rollback steps.
37. **R20 · R21** — Run type checking, automated tests and isolated database tests where applicable. Record the results and unresolved risks.
38. **R06 · R07 · R23** — Verify the reviewed revision in staging, then check deployment status, logs, queue health and regressions after any authorized rollout.
39. **R21** — Update the work log in AGENTS.md immediately after each change. Link the task, affected files, test evidence, release status, rollback and next action. Keep credentials, recipient identities and message contents out of the log.
40. **R07 · R21** — Mark items complete only after verification. Planning does not authorize live test messages or changes to delivery limits.
