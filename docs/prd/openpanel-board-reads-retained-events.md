# Blended ROAS board: full-year history

## Problem
The OpenPanel board "blended ROAS" shows 0 for April–July. ClickHouse retention drops months older than 4 months from `openpanel.events`, so those months have no install or purchase data.

## Goal
The board shows a full year: Play installs, spend, CPI, revenue and every ROAS column.

## Requirements
- Create a ClickHouse view `openpanel.events_all` over `events` UNION ALL `events_retained`. Use `events_retained` rows only for months no longer present in `events`, so nothing is double-counted during copy-then-drop.
- Check the query plan and confirm partition pruning still works.
- In `packages/trpc/src/routers/chart-acquisition-cost.ts` and the retention/cohort queries the report uses (both cohort halves and the booked-revenue query), read `events_all` only when the report has acquisition cost on. Other reports stay on `events`.
- Add tests next to the existing ones (`chart-acquisition-cost.test.ts`, retention table tests).
- Deploy to openpanel.regainapp.ai (host jitsu-dashboard1-regain) through a tailnet runner (`maker-runner.mjs run --tailnet --no-files`). Never use the decommissioned openpanel-prod.
- Open the board and check that April–July show data.

## Decisions
- Cohort start event `Application Installed` and `Server: Purchase` are kept in `openpanel.events_retained` (same columns as `events`, ReplacingMergeTree). The retention job copies them there before dropping a month. This is decided and being done in the lead session "Regain: Blended ROAS History".
- March–July 2026 installs are being back-filled from B2 tonight, handled elsewhere.

## Out of scope
- The retention job change and the B2 back-fill (lead session).

## Open questions
- Which branch deploys to openpanel.regainapp.ai? Branch off `feat/mixpanel-event-drop` unless the check shows otherwise.

## Status
- Built: `events_all` view is live on both ClickHouse replicas, and partition pruning works on both halves.
- Built: code change for `chart-acquisition-cost.ts` and related queries is committed.
- Tested: 73/73 tests pass and the changed files typecheck clean.
- Baseline captured: blended ROAS at 12 months shows Mar–Jul with 0 profiles; "Paid User retention" (unaffected) saved as a control (Aug 464, Sep 7,542, Oct 16,470).
- Working on: pushing the commit to the branch that builds production images, then deploying and checking the board.
