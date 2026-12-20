# Supabase performance changes · 20 December 2026

**Deployment boundary.** The connected Eflow database received five migrations through the Supabase plugin. The React client and admin changes are in the workspace and need a web release. Existing clients can continue calling the old readers. No user records were changed. [Baseline audit](README.md) · [Replay the checks](verify-reads.sql) · [Recovery SQL](performance-rollback.sql)

## What changed

| Live migration | Effect |
|---|---|
| [20261220062048](../../supabase/migrations/20261220062048_eflow_read_performance.sql) | Added a single-pass audit page with its total, an inbox window with the full unread count and a work summary for up to 40 authorized roots. Moved stable actor checks outside the per-row filter. |
| [20261220062139](../../supabase/migrations/20261220062139_eflow_anonymous_access.sql) | Restricted profile reads and six helper-dependent policies to signed-in access. Removed anonymous and PUBLIC execution from 136 audited function signatures. Preserved login discovery, Storage helpers and signed-in grants. |
| [20261220062426](../../supabase/migrations/20261220062426_storage_policy_initplans.sql) | Wrapped the direct identity checks in 14 Storage policies. Normalized predicates, actions, roles and policy modes matched the pre-change catalog. |
| [20261220063054](../../supabase/migrations/20261220063054_eflow_analytics_and_audit_reads.sql) | Added finance summaries for up to 25 authorized projects and combined the two permissive audit SELECT predicates. The restrictive gate still applies. |
| [20261220064602](../../supabase/migrations/20261220064602_eflow_verified_index_cleanup.sql) | Removed four equivalent nonunique indexes. Guarded the short transaction with NOWAIT table locks and definition, size and dependency checks. Verified the three retained indexes are valid. |

The website uses batched summaries for lists and keeps full authorized reads for inspectors and commands. Work summaries reject missing or invalid records. A timeout cannot trigger one fallback request per task. Selected office feeds apply project and office filters while preserving unlinked local tasks and cross-office projects. Board pagination seeks by creation timestamp and ID, including null timestamps. The shared task model consumes 71 of the 72 columns. It still reads full tasks for the board and keeps one exact coverage count at the start.

The notification bell and workspace fallback moved from 15 to 60 seconds. Project checks and shared invalidation listeners coalesce changes. The client stopped registering for tables outside the live publication. Views without published events can lag until a local refresh, resume or the visible fallback. No publication was broadened. Chat opens the most recent 100 messages and pages backwards. Task chat refreshes return to the latest window, so earlier history may need to be opened again.

Reports limit concurrent source reads. The journal exhausts ordered pages and chunks related IDs in groups of 100. Backup monitoring waits five seconds between ticks and skips hidden tabs and overlapping polls. No job schedule, compute sizing, pool limits, timeouts or autovacuum settings changed.

## Evidence after the migrations

The following paired read-only plans ran under transaction-local authenticated claims against the same updated database. The older queries use the current RLS policies too. This comparison isolates query shape. Each row is one sample. Run [the SQL](verify-reads.sql) under similar conditions to repeat it.

| Query | Previous shape | New shape | Shared buffer hits, previous → new |
|---|---:|---:|---:|
| Head, 26 task roots, full tree aggregate versus one summary batch | 399.111 ms | 110.099 ms | 11,569 → 8,814 |
| Admin, separate count and page versus one window | 1,329.571 ms | 666.572 ms | 21,840 → 12,036 |

The plans recorded zero shared reads for both pairs. These samples exclude browser rendering, HTTP overhead and simultaneous users. The bell window took 46.325 ms in a single sample. No before-and-after browser latency, traffic or spike reduction is claimed.

| Sampled identity | Office roots / nodes compared | Visible audit events out of 419 | Funding projects compared |
|---|---:|---:|---:|
| Head | 26 / 99 | 382 | 6 |
| Admin | 0 / 0 | 85 | 0 |
| Member | 4 / 3 | 2 | 2 |
| Accounting staff | 4 / 3 | 8 | 3 |

The sampled work summaries matched the existing reader for the checked roots, node membership, reviewer, blocker and eligibility fields. The audit and notification windows matched the direct reads and counts. Finance totals and task amounts matched the existing source. All four actors retained visibility of five directory rows. Anonymous SELECT on profiles returned false in the privilege check. These checks do not cover every account, personal-work history, real sign-in, Storage writes or a peak-load interval.

The final Advisor run had no duplicate-index or auth-initPlan findings. Remaining checks include [49 permissive-policy overlaps](https://supabase.com/docs/guides/database/database-linter?lint=0006_multiple_permissive_policies), [15 unindexed foreign keys](https://supabase.com/docs/guides/database/database-linter?lint=0001_unindexed_foreign_keys) and [104 unused-index notices](https://supabase.com/docs/guides/database/database-linter?lint=0005_unused_index). There was no measured justification for speculative index additions, mass drops or a broad policy merge. Security review still covers [three anonymous entry points](https://supabase.com/docs/guides/database/database-linter?lint=0028_anon_security_definer_function_executable), [348 signed-in definer functions](https://supabase.com/docs/guides/database/database-linter?lint=0029_authenticated_security_definer_function_executable), [61 RLS tables without policies](https://supabase.com/docs/guides/database/database-linter?lint=0008_rls_enabled_no_policy), [one public extension](https://supabase.com/docs/guides/database/database-linter?lint=0014_extension_in_public) and [leaked-password protection](https://supabase.com/docs/guides/auth/password-security#password-strength-and-leaked-password-protection). A finding alone does not establish a broken permission or a performance cause.

## Release and recovery

1. Release the client and admin build together. Check real sign-in, account switching, expired scope, personal and office work, admin audit, notifications, chat history, financial totals, uploads and reconnect recovery. Verify one work summary per 40 roots, one funding summary per 25 projects, one bell request and one audit request. Check the network trace for calls to the old reader on list pages.
2. Compare matched traffic windows using [diagnostics](diagnostics.sql) and [the comparison script](compare.py). Record per-screen p50 and p95 elapsed time, calls per refresh, execution milliseconds per call, buffer reads, database time per session, waits, timeout counts and CPU and disk metrics. Keep the statistics reset timestamp. Recheck after a peak period and after 24 hours. See [the verification plan](README.md#4-verification-and-rollback).
3. Stop the release for any visibility, coverage or finance mismatch. Restore the previous web build first and invalidate account caches. Existing RPCs remain available. Apply only the relevant [recovery section](performance-rollback.sql) in a reviewed forward migration after checking that definitions still match. Recheck the role matrix and index validity. Each optional concurrent index statement runs separately.
4. Keep the directory restriction and function hardening in place. If a public flow fails, isolate the exact dependency, review the necessary grant and repair only that flow. Never regrant broad anonymous access as a latency workaround.
