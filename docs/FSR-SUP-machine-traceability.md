> Superseded by FSR-SUP-traceability.md (audit of 8 Dec 2026).

# Supply requirements extension — FSR-SUP-045–059

**Status:** implementation candidate; acceptance tests not executed on MongoDB. Original source: `New FSR.csv` (10 nonblank requirement rows, all P0). Existing code, approvals, permissions, audit history, and existing warehouse balances are retained. No migration to another system.

| Requirement | Implementation | Acceptance check |
|---|---|---|
| FSR-SUP-045 | Each line has sourceKind; source selector in Supply form; separate installed inventory and warehouse balances. Legacy payloads retain their inferred source. | Four-source mixed entry, correct individual debits. |
| FSR-SUP-046 | Server verifies borrowing roles per line. UI hides borrowing source types for non-admins. | Staff sources exclude other allocations and machines; forged borrowing rejected. |
| FSR-SUP-047 | Admin/Super Admin requester, different Super Admin approver, current requester permission rechecked, impact assessment required. Transactional owner notification outbox delivered after commit. | No posting before approval; self-approval and missing assessment fail; owner notification after commit. |
| FSR-SUP-048 | MachineAssignment links actual existing Client machine ID and Store part ID; source picker filters assigned parts by selected machine. | Only assigned parts are returned; missing assignment rejected. |
| FSR-SUP-049 | Existing plain-text validation (3–500 trimmed characters), submit and approve. | Missing, 2-character and 501-character reasons rejected. |
| FSR-SUP-051 | Separate conditional installed-quantity update, aggregate per-assignment validation, recheck on posting. | Assigned 4, borrow 3 leaves 1; 5 rejected. |
| FSR-SUP-052 | Existing immutable movement, obligation and ledger models extended with machineAssignment. All stock, owed, line state and notification outbox writes share the same MongoDB transaction. Existing unique indexes prevent a second posting. | One debit, one obligation, duplicate approval rejected; fault-injected rollback. |
| FSR-SUP-053 | Repayment credit routes to the assignment instead of warehouse; settlement reversal uses same balance. Derived Partially Settled display and independent machine owed group. | Repay 2 of 3; assigned balance rises by 2, outstanding 1. |
| FSR-SUP-057 | Existing independently approved line reversal retained. | Reverse one selected line without changing the others. |
| FSR-SUP-059 | Machine reversals require restoration, with existing reason/evidence and independent approval; original machine assignment credited. | Borrow 3, reverse 3; unrelated warehouse and posted lines unchanged. |

Implementation areas: `models/MachineAssignment.js`, `services/supply/machine.js`, `services/supply/stock.js`, `services/supply/handlers/`, `services/supply/lifecycle.js`, `routes/supply.js`, Supply UI (`src/scenes/supply/`), existing notification outbox, and referential guards on Client/Store deletion and edits. No new approval engine. Existing schedule/report logic is not rewritten. Changes to notification infrastructure are limited to carrying the supply event type through the pre-existing outbox and presenting the required owner notice.

## Dependencies, ambiguities and management decisions

These are proposed supporting requirements, not approved additions to the original FSR list. No real assignment or contact data was supplied. Do not treat the initial inventory or notification recipient as known.

| Proposed dependency | Supports | Why / provisional implementation |
|---|---|---|
| DEP-M01: Installed part register | 048, 051, 052, 053, 059 (also references STO-041) | Existing machines contain serial, type and maintenance fields only. A separate machine/part balance is needed. Verified initial counts must not overlap warehouse stock. Registration tool supplied; no counts inferred. Full installation, removal, transfer and adjustment workflow and its permissions are not specified. |
| DEP-M02: Owner identity/contact | 047 | Client records have no user/account ownership link. Each machine assignment requires a verified active approved internal notification contact; setup checks a consistent contact per machine. No email/external notification is assumed. Management must confirm whether owner means external client, internal custodian, or both and who may maintain the mapping. No borrowing posts without a valid contact. |
| DEP-M03: Impact assessment | 047, 049 | A required 3–500 character free-text impact is used, consistent with existing reason validation; management must confirm structured severity, downtime, safety, and any escalation rules. Mandatory notification is not suppressed by the optional routine-supply notification setting. |
| DEP-M04: Transaction-capable database | 051, 052, 053, 059 | Use MongoDB replica set or Atlas; the existing standalone rollback fallback is not sufficient for machine stock. Machine balance writes refuse standalone posting. Verify unique indexes before deployment. |
| DEP-M05: Part identity and lifecycle | 048, 051, 053, 059 | Current Store item is used as the part identity reference, never its quantity for machine borrowing. Referenced identity edits/deletes and machine/client deletes are restricted. Management must decide catalogue identity, serial-level tracking, part retirement/reassignment, and authorized historical cleanup. Machine consumables are not assumed eligible. |
| DEP-M06: Repayments and reversals | 053, 057, 059 | Existing repayment sources, evidence, four-eyes approval and reversal rules preserved. A borrow with an effective repayment cannot be reversed until the settlement is independently reversed, avoiding double restoration. Mixed reversal with a machine line requires restoreStock=true; use separate reversal requests when non-machine lines need no restoration. Confirm policy for lost/damaged parts, external receipt allocation across machines, and emergency removal. |
| DEP-M07: Reference documents | 045–059 | The CSV refers to FSR-SUP-006/007/011/016/017, FSR-STO-041 and NFSR-GEN-001; their full requirement texts were not all supplied. Existing implementation/traceability is the baseline, not evidence of formal compliance with external standards. |

## Deployment and verification

1. Back up existing database and files. Use a staging environment first. Frontend archive is the supplied `src/` tree only: keep the real project's existing package manifest, configuration, public assets and dependencies. Merge the updated source into that project.
2. Backend has the existing package manifest and lockfile. Restore your own `.env` (use `.env.example` as reference), and run `npm ci`. The delivered ZIP intentionally excludes credentials, Git history, and incomplete node_modules.
3. Use a transaction-capable MongoDB deployment. Start the backend, verify required indexes including the unique `(client, machineId, storeItem)` index and the original per-line obligation/movement indexes. Do not register assignments against a standalone DB. No automatic changes to existing supply history or warehouse quantities are necessary.
4. Register verified machine part balances during a maintenance window. The JSON is an array of records containing `client`, `machineId` (embedded Client machine `_id`), `storeItem`, `ownerUser` (approved active user), and `quantity` (nonnegative integer). IDs must be actual Mongo ObjectIds, not invented values. Run `npm run register:machine-parts -- /path/to/verified.json` for validation, then add `--apply` only after verifying the source. Registration is insert-only and transactional; it does not deduct or add warehouse stock. Never rerun with made-up counts. The operating system/DB operator must be authorized; user-facing assignment maintenance is pending management approval.
5. Run `npm test`, `npm run test:supply`, `npm run test:supply:machine`, and `npm run check:supply`. Use a disposable database via `MONGO_TEST_URI` for integration tests: test harness resets its own `_test` database. Confirm frontend compile and browser workflows in the full frontend project. Inspect owner notification delivery and failed outbox rows. Existing integration suite is retained.

### Actual verification performed
- All backend JS/MJS files passed `node --check` (syntax only). All 77 frontend JS/JSX files parsed with TypeScript JSX parser without syntax diagnostics.
- Seven executable frontend helper assertions passed: valid machine line, missing impact, short justification, overdraw, aggregate overdraw, machine label, default source.
- New integration test suite `tests/supply-machine.integration.mjs` is included but unexecuted: npm offline install failed (missing package cache) and online retry timed out; no MongoDB executable or full frontend manifest was supplied. No production database connection, migration, browser build or deployment was performed. Consequently requirements are implemented in source but not certified as passed. Test cases may require adjustment after running in the real environment.
