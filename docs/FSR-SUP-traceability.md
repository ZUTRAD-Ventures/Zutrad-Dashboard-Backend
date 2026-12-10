# FSR-SUP traceability (audit of 8 Dec 2026)

Supersedes docs/FSR-SUP-traceability.md and docs/FSR-SUP-machine-traceability.md, which listed only 20 requirements and were out of date.

## How to read the status

- **U** - Implemented - verified by executed unit tests
- **I** - Implemented - code reviewed; integration test exists but could not be executed here
- **F** - Gap found and fixed in this audit - unit-tested

No requirement is marked fully verified end to end: the sandbox had no MongoDB (the integration suites need a replica set) and no network. Run `tests/*.integration.mjs` against a replica set before sign-off.

## Matrix

| ID | Feature | Status | Implementation | Tests |
|---|---|---|---|---|
| FSR-SUP-001 | Supply registration | U | handlers/supply.js submit/approve; utils/supplyRules.js approverProblem | supply-audit FSR-SUP-001/006; supply-fsr.integration.mjs |
| FSR-SUP-002 | Part selection | I | handlers/supply.js findStoreItem, IDENTITY_MISMATCH; models/Supply.js line snapshot | supply-lines.integration.mjs |
| FSR-SUP-003 | Client validation | F | utils/supplyRules.js classifySupplyDate; models/Supply.js postedAt guard; **new:** services/supply/periods.js + /supply/periods routes + Accounting periods dialog (create, close, reopen with second Super Admin, lock); context.js assertPostingPeriodOpen refuses closed and locked | supply-rules.test.js; supply-audit (dates, overlap, reopen rules, route guards). No integration test yet for posting into a closed period |
| FSR-SUP-004 | Available stock | I | handlers/supply.js conditional atomic stock update; stock.js moveStock | supply-fsr.integration.mjs (concurrency) |
| FSR-SUP-005 | Normal supply | I | handlers/supply.js | supply-fsr.integration.mjs |
| FSR-SUP-006 | Cross-client supply | U | handlers/supply.js (admin-only borrow, justification 3-500), obligations at approval | supply-audit; supply-fsr.integration.mjs |
| FSR-SUP-007 | Borrow obligation | I | handlers/supply.js approve -> Obligation | supply-fsr.integration.mjs |
| FSR-SUP-008 | Insufficient stock options | I | routes/supply.js GET /sources; supply.workflow.jsx alternatives (never auto-selected) | supply-lines.integration.mjs |
| FSR-SUP-009 | Borrow notification | I | handlers/supply.js approve -> outbox (dedupeKey per entry+recipient), delivered after commit | supply-machine.integration.mjs |
| FSR-SUP-010 | Owed list | I | routes/supply.js GET /owed; supply.owed.jsx | supply-additional.integration.mjs |
| FSR-SUP-011 | Repayment | I | handlers/repayment.js | supply-fsr.integration.mjs |
| FSR-SUP-012 | Repayment validation | I | handlers/repayment.js (uniqueKeys rcpt:ref) | supply-fsr.integration.mjs |
| FSR-SUP-013 | Owed status | U | utils/supplyObligationRules.js obligationStatus | supply-audit FSR-SUP-013 |
| FSR-SUP-014 | Ledger | I | services/supply/ledgerView.js; GET /supply/ledger (admin + supply|store permission) | supply-additional.integration.mjs |
| FSR-SUP-015 | Aged obligations | U | reminders.js, jobs/supplyJobs.js, supplyObligationRules.dueEvents, SupplyReminderSettings | supply-audit FSR-SUP-015 (schedule); integration for delivery |
| FSR-SUP-016 | Supply reversal | F | handlers/supplyReversal.js (withdrawn entries now refused with NOT_POSTED) | supply-fsr.integration.mjs |
| FSR-SUP-017 | Dependent repayments | I | handlers/settlementReversal.js; supplyReversal BORROW_HAS_SETTLEMENTS | supply-fsr.integration.mjs |
| FSR-SUP-018 | Corrections | U | models/Supply.js lockUpdates / isProtectedPath | supply-rules.test.js; supply-audit |
| FSR-SUP-019 | Bulk reversal | F | handlers/bulkReversal.js; UI: supply.jsx checkboxSelection (was missing, feature unreachable) | supply-audit (source guard); supply-additional.integration.mjs |
| FSR-SUP-020 | Supply history | U | history.js postedScope/canReadEntry; GET /supply, /history, /approvals | supply-audit FSR-SUP-020 |
| FSR-SUP-021 | Search and filters | U | history.js matchingLines; supply.jsx filters | supply-audit FSR-SUP-021 |
| FSR-SUP-022 | Pagination | I | GET /supply/history (sizes 10/25/50/100, stable sort); UI paginates client-side | supply-history.test.js |
| FSR-SUP-023 | Summary cards | I | supply.logic.jsx summary cards (labelled scope) | frontend helper tests |
| FSR-SUP-024 | Record ID | I | supply.jsx detail dialog (view/copy full ID) | - |
| FSR-SUP-025 | Export | U | history.js mayExport; GET /supply/export; AuditLog supply.history.export | supply-audit FSR-SUP-025 |
| FSR-SUP-026 | Attachment limits | F | services/supply/attachments.js enforceLimits + uploadErrorBody (11th file message fixed) | supply-audit FSR-SUP-026 |
| FSR-SUP-027 | Attachment access | I | routes/supply.js GET /files/:filename (scope + clean scan) | supply-fsr.integration.mjs |
| FSR-SUP-028 | Attachment management | F | attachments.js removalBlocker (sole backdate evidence cannot be hidden) | supply-audit FSR-SUP-028 |
| FSR-SUP-029 | Form cancellation | I | supply.workflow.jsx cancel confirmation; files staged only in browser | - |
| FSR-SUP-030 | Low-stock integration | I | services/supply/lowStock.js (shared item-type threshold) | supply-fsr.integration.mjs |
| FSR-SUP-031 | Item type dropdown | U | supply.lines.js DEFAULT_ITEM_TYPE; workflow.jsx | supply.lines.test.js; supply-audit |
| FSR-SUP-032 | Item type change confirmation | U | workflow.jsx confirm only when an item is selected | supply-audit (source guard) |
| FSR-SUP-033 | Consumable selection by serial | I | routes/supply.js /sources; workflow.jsx | supply-lines.integration.mjs |
| FSR-SUP-034 | Consumable search | U | history.js / UI search incl. serial, code | supply-audit |
| FSR-SUP-035 | Consumable part number exclusion | U | supply.lines.js; history.js csvHistory | supply.lines.test.js; supply-audit |
| FSR-SUP-036 | Lines per entry | U | utils/supplyRules.js MAX_LINES=50 | supply-audit |
| FSR-SUP-037 | Adding and removing lines | F | workflow.jsx (live region existed; line group + Remove labels added) | supply-audit (source guard) |
| FSR-SUP-038 | Entry-level shared data | I | handlers/supply.js entry-level fields | supply-lines.integration.mjs |
| FSR-SUP-039 | Line stock validation | U | supplyRules.stockLineErrors | supply-audit; supply.lines.test.js |
| FSR-SUP-040 | Duplicate line rejection | I | handlers/supply.js DUPLICATE_LINE; workflow.jsx lineProblems | supply.lines.test.js |
| FSR-SUP-041 | Atomic entry posting | I | handlers/supply.js single transaction; utils/atomic.js; faultInjection | supply-lines.integration.mjs |
| FSR-SUP-042 | Per-line records | I | models/Supply.js lines | supply-lines.integration.mjs |
| FSR-SUP-043 | Shared attachments | U | attachments on entry; UI one row per line | supply.lines.test.js |
| FSR-SUP-044 | Entry-level attachment limits | F | attachments.js (limit is per entry, wording fixed) | supply-audit FSR-SUP-044 |
| FSR-SUP-045 | Line-level source | I | handlers/supply.js sourceKind per line | supply-lines.integration.mjs |
| FSR-SUP-046 | Per-line borrowing permission | I | handlers/supply.js 403 for non-admin borrow lines | supply-lines.integration.mjs |
| FSR-SUP-047 | Machine source role | I | handlers/supply.js machine source, impact assessment, owner outbox | supply-machine.integration.mjs |
| FSR-SUP-048 | Machine and part selection | I | GET /sources machine assignments | supply-machine.integration.mjs |
| FSR-SUP-049 | Machine borrow justification | I | handlers/supply.js justification | supply-machine.integration.mjs |
| FSR-SUP-050 | Machine owner restriction | I | handlers/supply.js submit+approve owner checks | supply-machine.integration.mjs |
| FSR-SUP-051 | Machine quantity deduction | I | stock.js moveStock machineAssignment | supply-machine.integration.mjs |
| FSR-SUP-052 | Machine obligation | I | Obligation machine fields | supply-machine.integration.mjs |
| FSR-SUP-053 | Machine repayment | I | handlers/repayment.js | supply-machine.integration.mjs |
| FSR-SUP-054 | Machine repayment type check | I | handlers/repayment.js machine type check | supply-machine.integration.mjs |
| FSR-SUP-055 | Owed party type | I | owed list rows (client/machine, owner) | supply-additional.integration.mjs |
| FSR-SUP-056 | Owed party filter | I | GET /owed filters; supply.owed.jsx | supply-additional.integration.mjs |
| FSR-SUP-057 | Line reversal | F | handlers/supplyReversal.js per-line reversal | supply-fsr.integration.mjs |
| FSR-SUP-058 | Entry status | I | routes serializeSupply displayStatus | supply.lines.test.js |
| FSR-SUP-059 | Machine-sourced reversal | I | supplyReversal restoreStock | supply-machine.integration.mjs |
| FSR-SUP-060 | Item type filter | U | history.js itemType filter | supply-audit |
| FSR-SUP-061 | Expandable lines in history | I | supply.jsx grouped view (expandable lines) | - |
| FSR-SUP-062 | Line-level CSV export | U | history.js csvHistory | supply-audit |
| FSR-SUP-063 | Line-level JSON export | I | GET /export?format=json | - |
| FSR-SUP-064 | Low-stock alert per posting | I | lowStock.js dedupeKey per posting+item | supply-fsr.integration.mjs |
| FSR-SUP-065 | Import format | U | services/supply/history.js mayImport; imports.js | supply-audit FSR-SUP-065; supply-import-reader.test.py |
| FSR-SUP-066 | Import entry grouping | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-067 | Import entry consistency | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-068 | Import attachment supply | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-069 | Import attachment matching | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-070 | Import attachments optional | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-071 | Import preview validation | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-072 | Import row errors | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-073 | Import file errors | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-074 | Import near-duplicate warning | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-075 | Import row authorization | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-076 | Import confirmation | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-077 | Import revalidation | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-078 | Import entry atomicity | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-079 | Import attachment finalization | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-080 | Import batch idempotency | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-081 | Import scan gating | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-082 | Import report counts | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-083 | Import created IDs | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-084 | Import attachment results | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-085 | Import error download | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-086 | Import cancellation | I | services/supply/imports.js, scripts/supply-import-reader.py, routes /supply/import/*, supply.additional.jsx | supply-import-reader.test.py (5 pass); supply-additional.integration.mjs |
| FSR-SUP-087 | Approved owed-stock write-off | I | handlers/writeOff.js; supply.additional.jsx | supply-additional.integration.mjs |

## Defects found and fixed

1. **FSR-SUP-019** - the history grid had no row tick boxes, so 'Reverse selected' could never be enabled. Added `checkboxSelection` (Super Admin) and `isRowSelectable` (posted lines only); selection clears after a batch is sent.
2. **FSR-SUP-026/044** - an 11th file produced 'Unexpected file field'. Limit wording is now one shared set (`LIMIT_TEXT`).
3. **FSR-SUP-003** - the posting timestamp could be rewritten by any update. Only the approval claim (filtered on `pending_approval`) may now write it.
4. **FSR-SUP-028** - the only evidence file of a supply backdated more than 30 days could be hidden. Now refused (`EVIDENCE_REQUIRED`).
5. **FSR-SUP-016** - a withdrawn entry passed the 'not posted' check and failed later with a misleading code. Now `NOT_POSTED`.
6. **Compatibility** - `GET /supply` with no status began returning reversed entries, which Dashboard, Profile and Notifications did not expect. The posted-only default is restored; `status=all` (Supply page) is unchanged.
7. **FSR-SUP-037/021** - line group and Remove button labels for screen readers; search placeholder and label now name codes and serials.

## Dependencies and decisions (resolved where it was safe to)

| Item | Decision | Status |
|---|---|---|
| Malware scanner (NFSR-SUP-002, FSR-SUP-026/081) | Uploads must keep failing closed; a bypass flag would defeat the requirement. `CLAMAV_HOST`/`CLAMAV_PORT` already point at any clamd, so run clamd on a separate host or a larger shape (it needs about 1 GB RAM, more than the E2.1.Micro has). | Deployment action for you |
| MongoDB replica set | Required for transactions. An Atlas cluster qualifies; a standalone mongod does not. | Documented |
| Reminder escalation (FSR-SUP-015) | **Changed:** with no designated Super Admin configured, day-30 escalation now goes to every active Super Admin instead of nobody. A configured designee still takes precedence. | Fixed, unit-tested |
| Ledger scope (FSR-SUP-014) | Kept: Admins with the Supply or Store permission see the whole ledger; staff see none. Matches the owed list. Narrow it only if you want per-client admin scoping. | Decision recorded |
| Expired requests (FSR-SUP-020) | Not built. It needs a policy value and changes approval statuses, stock-key release and the UI, which I cannot safely ship without running the integration suites. Suggested policy: expire pending requests after 14 days, configurable, off by default. | Open: needs your policy and an integration run |
| Closed accounting periods (FSR-SUP-003) | **Built** with the recommended rules: Super Admin only; whole-day ranges, no overlaps; closing leaves pending requests pending (they post into the next open period); reopening needs a 10-500 character reason and a different Super Admin; optional permanent lock; every action audited. Posting stays stamped with the real approval day. | Implemented, unit-tested; integration run still needed |
| Evidence/legal holds (FSR-SUP-028) | Honoured when `evidenceHold`/`legalHold` is set. Until a hold workflow is specified, a Super Admin sets them in the database. | Open: workflow not specified |
| Write-off then reversal (FSR-SUP-017/087) | A borrow with a write-off cannot be reversed. A write-off reversal needs its own specified workflow. | Open: not specified |
| Missing requirement texts | NFSR-SUP-002/003/020, NFSR-GEN-001/008/010/020/028 and FSR-STO-018/019/020/022/032/033/041 were not supplied; non-functional coverage cannot be checked until they are. | Open: needs the documents |

## Test results (this audit)

- Backend `npm test`: 118 tests, 113 pass, 2 fail, 3 skipped. Both failures are Reports tests (NFSR-REP-001, FSR-REP-012), outside Supply and not changed.
- New `tests/supply-audit.test.js`: all pass, including front-end source guards when `FRONTEND_SRC` points at the React `src`.
- `python3 tests/supply-import-reader.test.py`: 5 pass.
- Front end: 78 files parse; 4 helper tests pass.
- Integration suites: **not run** (no MongoDB).

## Other observations

- The history table loads all authorized entries and paginates in the browser; the paginated `/supply/history` endpoint exists but is unused by the page.
- Row actions for pending/rejected entries in the history grid are unreachable by design (those live in the approvals dialog).
