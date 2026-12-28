# Open AutoDM delivery and growth roadmap

## Implementation constraint for all 12 phases

Use the existing TypeScript, React, Next.js, Supabase PostgreSQL and SQL stack, current dependencies and existing test harnesses. External repositories are read-only examples. Do not copy source, install packages, introduce languages, runtimes, databases, external services, test tools or additional workers. If a requirement cannot be met within this scope, document the gap and discuss it before changing the stack.

For each task, trace the relevant example in detail. Record its input, decision rules, stored state, concurrency behavior, failure handling, edge cases and tests. Compare with our current behavior, identify the missing requirement and write an independent implementation with acceptance tests. Distinguish observed upstream behavior from our own design decisions.

[GitHub reference guide for all 40 checks](GITHUB-REFERENCES.md)

Baseline: 4004493. This is a work plan. Unchecked items are unverified or outstanding. Keep existing features working. Use US English for product copy, errors, and docs. Use synthetic recipients and mocked provider responses in tests.

## P0 · Delivery reliability

### 01 · Smart Queue 2.0
Start here. Extend the existing PostgreSQL queue, job leases, comment receipts, and Queue tab.
- [ ] Record baseline throughput, wait time (median and p95), oldest job age, deadlines, and backlog by account and reel. Never log message bodies or tokens.
- [ ] Distribute work fairly across reels and accounts while preserving per-contact order, interaction priority, and independent account limits.
- [ ] Add search, status/reel filters, wait estimates, cancellation of pending jobs, and reversible pause/resume distinct from emergency stop. Recheck eligibility on resume.
- [ ] Test 1,000 and 10,000 synthetic events, a hot reel, two accounts, worker crashes, and concurrent cancellation. Reconcile all jobs, prevent starvation and duplicate sends, and report expired work.

### 02 · Adaptive rate limits
Depends on 01. Start in observation mode.
- [ ] Check current Meta documentation and record actual limits and signals available for each endpoint. Distinguish internal caps from provider limits.
- [ ] Honor Retry-After, account holds and usage signals. Reduce throughput on throttling, recover gradually, and retain a conservative fallback if signals disappear.
- [ ] Review the 10/hour, 30/day, 60-second gap and burst-stop settings against measured demand. Document capacity, rollback values and per-account configuration before changing production.
- [ ] Simulate 429s, missing headers, clock skew and sustained load. Verify no early retry, cross-account slowdown or retry after deadline.

### 03 · Account health
Depends on 01 and 02.
- [ ] Display connection, permissions, token expiration and refresh, webhook activity, scheduler heartbeat, queue age, error rates and holds separately for each account.
- [ ] Distinguish an idle account from a broken subscription. Flag stale processing after three missed checks and escalating failure rates.
- [ ] Add configurable email or Telegram notifications with deduplication, recovery notices and redaction. Test with a mock destination.
- [ ] Simulate token expiration, provider restriction and worker outage. Show the cause and safe next action. Never clear owner stops automatically.

### 04 · Advanced anti-spam
Depends on 01. Preserve one opening DM per account, post and commenter, opt-outs and optional reply rotation.
- [ ] Add cross-reel cooldowns, per-recipient frequency caps, exclusions, a scoped blocklist and explicit precedence for STOP and human handoff.
- [ ] Flag suspicious bursts and complaints for review. Provide reason codes and an operator override for false positives.
- [ ] Test emoji-only comments, replies, own comments, repeated events, deleted rules and changes to account scope. Ensure a replay cannot bypass a block or trigger a second public reply.

### 05 · Error recovery center
Depends on 01–04. Preserve the existing preflight retry and confirmed throttling paths.
- [ ] Separate retryable checks, explicit rejections, unknown outcomes, permanent failures and expired jobs. Show attempt history, next retry and sanitized reasons.
- [ ] Add a filtered failure view, individual and bulk retry previews, eligibility checks, confirmation and an audit trail. Revalidate inside the transaction.
- [ ] Simulate provider timeouts, lost acknowledgments, expired credentials, policy errors and retry exhaustion. Never resend an accepted or uncertain delivery automatically. Never replay a successful DM to recover a failed public reply.

## P1 · Content and measurement

### 06 · Reel management
Depends on 01 and 04.
- [ ] Show the correct cover, caption, publication date, permalink and available engagement data. Refresh expired covers and label all-post previews.
- [ ] Add search, bulk selection, multiple reels per rule, draft duplication, templates, activation schedules and destination editing without resetting receipts.
- [ ] Detect deleted media and overlapping rules. Preview the winning rule before activation. Verify exactly one applicable rule per comment and no cross-account changes.

### 07 · Advanced analytics
Depends on 01 and 06.
- [ ] Count received comments, unique people, suppressed repeats, accepted DMs, confirmed public replies, failures, pending jobs and latency by reel and account. Separate accepted from delivered and read.
- [ ] Track unique link clicks, define CTR denominators, support UTM parameters and distinguish clicks from measured site visits.
- [ ] Add daily, weekly and monthly reports, reel rankings, account comparisons, US time zones and export. Reconcile with fixtures including retries, DST and zero denominators.

### 08 · Smart follow-up
Depends on 04, 05 and 07. Audit existing reminder and link tracking code first.
- [ ] Allow one configurable reminder per eligible recipient and link. Require a qualifying interaction and an open messaging window. A website click alone does not grant permission.
- [ ] Cancel on click, opt-out, human takeover, rule deactivation or expiration. Test simultaneous clicks and sends, and keep reminders off until configured.

## P2 · Audience and automation tools

### 09 · CRM and segmentation
Depends on 04 and 07.
- [ ] Add tags, segments, returning-reader and VIP criteria, contact preferences and a history of source reels, messages and measured clicks. Do not infer reading from a click.
- [ ] Support timed or indefinite human takeover and explicit resume. Test tenant isolation, opt-outs, retention and deletion.

### 10 · A/B testing
Depends on 07 and 09.
- [ ] Assign stable variants per contact and campaign. Support DM copy and button variants with exposure counts and comparable attribution windows.
- [ ] Verify allocation, replay stability, no extra messages, minimum sample criteria and safe rollback to a control.

### 11 · Flow Builder runtime
Depends on 04, 05, 08 and 09. Keep the current visual builder in draft mode until validated.
- [ ] Add versioned publishing, simulation, conditional routing, follow checks, delays, message cards, story-part linking and handoff.
- [ ] Map every send to the guarded queue. Reject loops and invalid windows. Test version rollback, paused flows and coexistence with linear rules.

### 12 · AI comment classification
Depends on 04, 09 and 11.
- [ ] Define English labels for story requests, questions, complaints, suspicious content and uncertain intent. Minimize data sent to any model.
- [ ] Evaluate on labeled synthetic examples in shadow mode. Report false positives, false negatives, latency and cost. Route uncertain cases to review.
- [ ] Test malicious comment text and provider outages. Classification cannot override opt-outs, send limits or approved destinations.

## Release checklist for each phase
- [ ] Record baseline, implementation scope, migration order and rollback steps.
- [ ] Run type checking, automated tests and isolated database tests where applicable. Record the results and unresolved risks.
- [ ] Verify the reviewed revision in staging, then check deployment status, logs, queue health and regressions after any authorized rollout.
- [ ] Update the work log in AGENTS.md immediately after each change. Link the task, affected files, test evidence, release status, rollback and next action. Keep credentials, recipient identities and message contents out of the log.
- [ ] Mark items complete only after verification. Planning does not authorize live test messages or changes to delivery limits.
