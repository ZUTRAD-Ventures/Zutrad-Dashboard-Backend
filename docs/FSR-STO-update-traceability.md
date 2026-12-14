# Store requirements: audit, traceability and status

Baseline: `docs/requirements/STO-FSR.csv` (77 requirements: the 57 delivered in the previous update plus 20 that
had never been audited). Machine-readable registry: `docs/traceability/sto.registry.json`.
The matrix in section 3 is **generated** by `npm run trace:doc` from that registry, the files on disk and the
tests whose titles carry the requirement id, so it cannot claim more than the repository contains.

## 1. Result

| | |
|---|---|
| Requirements | **77**, all implemented across backend, database and frontend |
| Complete | 55 |
| Complete, with a documented limit or decision | 22 (section 4) |
| Not implemented / partial | 0 |
| Requirements with at least one automated test carrying their id | 77 / 77 (enforced by `npm run trace`) |

"Complete" means: the requirement's acceptance criteria were checked literally by an automated test against the real
server and database, and, where it has a screen, the real component was rendered and exercised. It does **not** mean
"tested in a browser" (global caveat G1) .

The previous delivery marked 57 requirements done. This audit found that **17 of those 57 had a real gap against their
acceptance criteria** (013, 014, 015, 016, 017, 019, 024, 025, 026, 027, 043, 057, 063, 072, 073, 076, 077), and that **4 of the 20
requirements audited for the first time** (002, 003, 023, 044) also had one, plus defects in my own frontend work (section 2). All are fixed and re-tested.

## 2. What the audit found and fixed

Method: (1) re-read every acceptance criterion; (2) wrote probe suites that test each one literally, including the 20 requirements
never tested before; (3) read the UI code for criteria an API test cannot see; (4) ran the real page with the real MUI DataGrid.

| # | Finding | Requirement(s) | Fix | Evidence |
|---|---|---|---|---|
| A1 | A serial submitted as `serial` (or inside a consumable line) was **silently accepted/ignored**; only `serialNumber` was rejected | 044 | One check on the part and every line, six field names | audit: `[FSR-STO-044]`; unit |
| A2 | A part awaiting Main/Spare review could still be **transferred, adjusted, received and supplied**; "resolved before activation" was not enforced | 057 | `assertOperable` on every stock operation incl. Supply; list in `QUARANTINE_BLOCKS` | audit: `[FSR-STO-057]`; unit |
| A3 | A machine belonging to another client was reported as "not found", not as an owner mismatch | 063, 076 | Look the machine up globally to give `MACHINE_OWNER_MISMATCH` | audit: `[FSR-STO-063]` |
| A4 | Import could not register one SKU with separate owner balances ("same SKU in multiple allocations"); any repeat was an error | 002, 003, 019 | Same new code + different owner = one item, several allocations; same owner twice, or a different item under one code, = distinct errors; existing SKUs stay untouched | audit; unit |
| A5 | **Owed-stock screen did not exist** (API only): no filters, no repayment entry point, no export button | 024, 025, 026 | `StoreOwedDialog.jsx`; opens the shared settlement dialog | page test |
| A6 | History screen showed only movements: **repayments and reversals missing**, no reconciliation, no reference column | 027 | Unified timeline + reconciliation notice | page test |
| A7 | Summary cards: low-stock and owed were not split by item type; clickable cards were **not keyboard-operable** | 014 (and WCAG 2.1.1) | Split line on all four cards; cards are focusable toggle buttons | page test |
| A8 | Approvals panel showed a machine-type correction as "Adjustment undefined ..." and offered Approve on your **own** request | 077, 007, 008 | Proper text; no self-approval offered (server already refused it) | page test |
| A9 | **Notifications page computed its own low-stock alert**: fixed threshold 2 for every item, regenerated daily, ignoring the new thresholds and the once-per-crossing rule; server alerts were shown as "schedule" items | 015, 016, 072, 073 | Client rule removed; server alerts shown as low-stock alerts and obey the person's low-stock toggle | audit: inbox test; lint |
| A10 | Client Machines only offered 4 machine types, so parts of Hitachi, EIDOS and Markem-Imaje could **never be assigned** | 063, 076 | List follows the machine master data (falls back to the old four) | lint/parse only (L8) |
| A11 | No way to reach the shared Supply workflow from Store | 023 | "Supply / Borrow" link | page test |
| A12 | **Frontend defect I introduced:** the Store grid looped forever with a controlled `sortModel` created each render (froze the page; my earlier stand-in grid hid it) | 013 | Memoised models, change-detecting handlers | real-DataGrid page test; bisect experiment in `frontend-smoke/README.md` |
| A13 | After saving, the serial actually issued was not shown, nor whether the previewed one had been taken; the serial preview change was not announced to assistive technology (WCAG 4.1.3) | 042, 043 | Message states the issued serial and any difference | code review; message is an Alert |
| A14 | `GET /store/list` was open to any signed-in user without Store/Supply permission | 017 (permissions) | Requires store or supply permission | permission matrix: 29 endpoints x 5 identities |
| A15 | Record-scope rule was applied to list/details/history/export but not to assignments or owed, and was untestable | 017, 027 | Applied everywhere; guarded test seam proves every read path honours a rule | audit2 scope test |

Verified correct with **no change needed** (probed literally; the others needed a fix above): 001, 004-006, 009-012, 018, 020-022, 028-041, 045-056, 058-062, 064-071, 074-075.

## 3. Requirements matrix (generated)

<!-- TRACE:BEGIN -->
| ID | Requirement | Status | Implementation | UI | Automated tests | Limits |
|---|---|---|---|---|---|---|
| 001 | Part registration <br><sub>Registration of Parts and Consumables, one transaction</sub> | Complete | `services/itemCreation.js`<br>`utils/storeValidation.js`<br>`routes/store.js` | `scenes/store/store.jsx`<br>`scenes/store/store.logic.jsx` | `tests/store-fsr.integration.mjs` | — |
| 002 | Part identity <br><sub>Case/space-folded unique stock-code key; one item, many owner allocations</sub> | Complete, with limits | `services/storeCore.js`<br>`models/StoreItem.js`<br>`utils/normalize.js`<br>`utils/importPlan.js`<br>`services/itemCreation.js` | — | `tests/store-audit.integration.mjs`<br>`tests/store-audit2.integration.mjs`<br>`tests/store-fsr-update.unit.test.js` | L20 |
| 003 | Stock allocation | Complete | `services/storeCore.js`<br>`models/StockAllocation.js`<br>`routes/store.js` | `scenes/store/store.jsx` | `tests/store-audit.integration.mjs`<br>`tests/store-fsr-update.unit.test.js` | — |
| 004 | Field validation | Complete | `utils/storeValidation.js`<br>`config/storePolicy.js` | `scenes/store/store.logic.jsx` | `tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 005 | Machine categories | Complete | `config/machineTypes.js`<br>`services/machineCategories.js`<br>`routes/storeAdmin.js` | `scenes/store/store.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-audit2.integration.mjs`<br>`tests/store-fsr.integration.mjs` | — |
| 006 | Metadata editing | Complete | `routes/store.js`<br>`models/StockItemHistory.js`<br>`models/StoreItem.js` | `scenes/store/store.logic.jsx` | `tests/store-audit.integration.mjs` | — |
| 007 | Ownership transfer | Complete | `routes/store.js`<br>`models/StockOperationRequest.js` | `scenes/store/StockOperationsPanel.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-audit.integration.mjs`<br>`tests/store-audit2.integration.mjs` | — |
| 008 | Stock adjustment | Complete | `routes/store.js`<br>`models/StockOperationRequest.js` | `scenes/store/StockOperationsPanel.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-audit.integration.mjs`<br>`tests/store-audit2.integration.mjs` | — |
| 009 | Stock receipt | Complete | `routes/store.js`<br>`models/StockMovement.js` | `scenes/store/StockOperationsPanel.jsx` | `tests/store-audit.integration.mjs`<br>`tests/store-audit2.integration.mjs` | — |
| 010 | Stock archive and restoration | Complete | `services/archive.js`<br>`routes/store.js` | `scenes/store/StoreItemDetails.jsx`<br>`scenes/store/store.jsx` | `frontend-smoke/component-smoke.jsx`<br>`tests/store-audit2.integration.mjs`<br>`tests/store-fsr.integration.mjs` | — |
| 011 | Part details | Complete | `routes/store.js` | `scenes/store/StoreItemDetails.jsx` | `frontend-smoke/component-smoke.jsx`<br>`tests/store-fsr.integration.mjs` | — |
| 012 | Search | Complete, with limits | `utils/storeQuery.js`<br>`routes/store.js` | `scenes/store/store.jsx`<br>`scenes/store/store.logic.jsx` | `tests/store-audit2.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | L15 |
| 013 | Pagination | Complete, with limits | `utils/storeQuery.js`<br>`routes/store.js` | `scenes/store/store.jsx`<br>`scenes/store/store.logic.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | L16 |
| 014 | Summary cards | Complete, with limits | `utils/storeQuery.js`<br>`routes/store.js` | `scenes/store/store.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-audit2.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | L11 |
| 015 | Low-stock threshold | Complete | `utils/lowStock.js`<br>`services/lowStockService.js`<br>`routes/storeAdmin.js`<br>`models/StoreSettings.js` | `scenes/store/store.jsx`<br>`scenes/store/StoreAdminDialog.jsx` | `frontend-smoke/component-smoke.jsx`<br>`frontend-smoke/page-smoke.jsx`<br>`tests/store-audit2.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 016 | Low-stock notification <br><sub>Replaced the hard-coded client-side alert in the Notifications page</sub> | Complete, with limits | `services/lowStockService.js`<br>`utils/notify.js`<br>`routes/supply.js`<br>`routes/store.js` | `scenes/notifications/notifications.logic.jsx` | `tests/store-audit2.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | L9 |
| 017 | Inventory export | Complete, with limits | `routes/store.js`<br>`utils/storeScope.js`<br>`config/storePolicy.js`<br>`routes/auth.js` | `scenes/store/store.logic.jsx`<br>`scenes/global/management.logic.jsx` | `tests/store-audit.integration.mjs`<br>`tests/store-audit2.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | L6 |
| 018 | Import format | Complete, with limits | `routes/storeImport.js`<br>`services/importService.js`<br>`utils/xlsxLite.js`<br>`utils/csvParse.js`<br>`config/storeImportColumns.js` | `scenes/store/StoreImportDialog.jsx` | `frontend-smoke/component-smoke.jsx`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | L12 |
| 019 | Import preview | Complete | `services/importService.js`<br>`utils/importPlan.js` | `scenes/store/StoreImportDialog.jsx` | `frontend-smoke/component-smoke.jsx`<br>`tests/store-audit.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 020 | Import confirmation | Complete, with limits | `services/importService.js`<br>`services/itemCreation.js`<br>`config/storePolicy.js`<br>`routes/auth.js` | `scenes/store/StoreImportDialog.jsx` | `frontend-smoke/component-smoke.jsx`<br>`tests/store-audit2.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | L3 |
| 021 | Import normalization | Complete | `utils/machineCatalog.js`<br>`utils/xlsxLite.js`<br>`utils/csvParse.js`<br>`config/machineTypes.js` | — | `tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 022 | Import report | Complete, with limits | `services/importService.js`<br>`models/StoreImportBatch.js` | `scenes/store/StoreImportDialog.jsx` | `frontend-smoke/component-smoke.jsx`<br>`tests/store-fsr.integration.mjs` | L10 |
| 023 | Borrow integration <br><sub>No separate Store borrow endpoint: the Store page links to the shared Supply workflow</sub> | Complete | `routes/supply.js`<br>`services/lowStockService.js` | `scenes/store/store.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-audit.integration.mjs` | — |
| 024 | Owed stock view | Complete, with limits | `services/owed.js`<br>`routes/storeAdmin.js` | `scenes/store/StoreOwedDialog.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-audit.integration.mjs`<br>`tests/store-fsr.integration.mjs` | L5 |
| 025 | Owed settlement | Complete | `routes/supply.js`<br>`services/owed.js` | `scenes/store/StoreOwedDialog.jsx`<br>`scenes/store/store.logic.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-audit.integration.mjs` | — |
| 026 | Owed export | Complete | `routes/storeAdmin.js` | `scenes/store/StoreOwedDialog.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-audit2.integration.mjs`<br>`tests/store-fsr.integration.mjs` | — |
| 027 | Movement history | Complete, with limits | `routes/store.js`<br>`utils/storeScope.js`<br>`models/StockMovement.js` | `scenes/store/store.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-audit2.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | L6 |
| 028 | Machine master data | Complete | `services/machineCategories.js`<br>`models/MachineCategory.js`<br>`utils/machineCatalog.js`<br>`routes/storeAdmin.js` | `scenes/store/StoreAdminDialog.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-audit2.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 029 | Item type selection | Complete | `utils/storeValidation.js`<br>`services/itemCreation.js`<br>`models/StoreItem.js` | `scenes/store/store.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-audit.integration.mjs` | — |
| 030 | Item type immutability | Complete | `models/StoreItem.js`<br>`routes/store.js` | — | `tests/store-audit.integration.mjs` | — |
| 031 | Consumable registration | Complete, with limits | `services/itemCreation.js`<br>`utils/storeValidation.js` | `scenes/store/store.jsx` | `tests/store-audit.integration.mjs` | L15 |
| 032 | Consumable part number exclusion | Complete | `utils/storeValidation.js`<br>`models/StoreItem.js`<br>`routes/store.js` | `scenes/store/store.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-audit.integration.mjs` | — |
| 033 | Consumable identification | Complete, with limits | `services/storeCore.js`<br>`routes/store.js` | `scenes/store/store.jsx` | `tests/store-audit.integration.mjs` | L15 |
| 034 | Consumable bulk quantity | Complete | `services/itemCreation.js` | — | `tests/store-audit.integration.mjs`<br>`tests/store-fsr.integration.mjs` | — |
| 035 | Optional consumable lines | Complete | `services/itemCreation.js` | `scenes/store/ConsumableLines.jsx`<br>`scenes/store/store.jsx` | `frontend-smoke/component-smoke.jsx`<br>`tests/store-fsr.integration.mjs` | — |
| 036 | Consumable lines atomic save | Complete | `services/itemCreation.js`<br>`utils/atomic.js` | `scenes/store/ConsumableLines.jsx` | `tests/store-fsr.integration.mjs` | — |
| 037 | Serial format | Complete | `utils/serialFormat.js`<br>`models/StoreItem.js` | — | `tests/store-audit.integration.mjs` | — |
| 038 | Serial prefixes | Complete | `config/machineTypes.js`<br>`utils/serialFormat.js` | — | `tests/store-audit.integration.mjs` | — |
| 039 | Serial sequence continuity | Complete | `utils/serial.js`<br>`utils/serialFormat.js` | — | `tests/store-audit.integration.mjs` | — |
| 040 | Server-side serial generation | Complete | `utils/serial.js`<br>`models/SerialReservation.js`<br>`models/Counter.js` | — | `tests/store-audit.integration.mjs`<br>`tests/store-audit2.integration.mjs` | — |
| 041 | Read-only serial field <br><sub>Read-only (not disabled) field</sub> | Complete, with limits | — | `scenes/store/store.jsx` | `frontend-smoke/page-smoke.jsx` | L18 |
| 042 | Serial preview update | Complete | `routes/store.js` | `scenes/store/store.logic.jsx` | `frontend-smoke/page-smoke.jsx` | — |
| 043 | Serial provisional label | Complete | `routes/store.js` | `scenes/store/store.logic.jsx`<br>`scenes/store/store.jsx` | `frontend-smoke/page-smoke.jsx` | — |
| 044 | Client-submitted serial rejection | Complete | `services/itemCreation.js`<br>`routes/store.js` | — | `tests/store-audit.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 045 | Serial immutability | Complete | `models/StoreItem.js`<br>`routes/store.js` | — | `tests/store-audit.integration.mjs` | — |
| 046 | Serial non-reuse | Complete | `models/SerialReservation.js`<br>`utils/serial.js`<br>`services/archive.js` | — | `tests/store-audit.integration.mjs`<br>`tests/store-audit2.integration.mjs` | — |
| 047 | Import serial retention | Complete | `services/itemCreation.js`<br>`utils/serialFormat.js` | — | `tests/store-audit.integration.mjs` | — |
| 048 | Import serial rejection | Complete | `utils/serialFormat.js`<br>`utils/importPlan.js` | — | `tests/store-fsr-update.unit.test.js` | — |
| 049 | Import serial padding | Complete | `utils/serialFormat.js`<br>`utils/importPlan.js` | — | `tests/store-fsr-update.unit.test.js` | — |
| 050 | Sequence raise on import | Complete | `services/itemCreation.js`<br>`utils/serialFormat.js` | — | `tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 051 | Sequence migration | Complete, with limits | `services/migration.js`<br>`services/exceptions.js`<br>`scripts/migrate-store-fsr.js`<br>`scripts/migrate-store-serials.js` | `scenes/store/StoreAdminDialog.jsx` | `tests/store-audit2.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | L14 |
| 052 | Bulk serial block reservation | Complete | `services/itemCreation.js`<br>`utils/serialFormat.js` | — | `tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 053 | Serial allocation order | Complete | `utils/serialFormat.js`<br>`utils/importPlan.js` | `scenes/store/StoreImportDialog.jsx` | `frontend-smoke/component-smoke.jsx`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 054 | Prefix uniqueness | Complete | `services/machineCategories.js`<br>`models/MachineCategory.js` | `scenes/store/StoreAdminDialog.jsx` | `tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 055 | Prefix assignment | Complete | `services/machineCategories.js` | `scenes/store/StoreAdminDialog.jsx` | `tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 056 | Prefix immutability | Complete | `services/machineCategories.js` | — | `tests/store-audit2.integration.mjs`<br>`tests/store-fsr.integration.mjs` | — |
| 057 | Main or Spare required | Complete, with limits | `models/StoreItem.js`<br>`utils/storeValidation.js`<br>`services/storeCore.js`<br>`services/migration.js`<br>`services/exceptions.js`<br>`config/storePolicy.js`<br>`routes/supply.js` | `scenes/store/StoreAdminDialog.jsx`<br>`scenes/store/store.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-audit.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | L13 |
| 058 | Classification display | Complete | `routes/store.js` | `scenes/store/store.jsx`<br>`scenes/store/StoreItemDetails.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-fsr.integration.mjs` | — |
| 059 | Classification history | Complete | `models/StockItemHistory.js`<br>`routes/store.js`<br>`services/exceptions.js` | — | `tests/store-fsr.integration.mjs` | — |
| 060 | Consumable classification exclusion | Complete | `models/StoreItem.js`<br>`utils/storeValidation.js`<br>`services/storeCore.js` | `scenes/store/store.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 061 | Assignment at registration | Complete, with limits | `services/assignments.js`<br>`services/itemCreation.js`<br>`routes/store.js` | `scenes/store/store.jsx`<br>`scenes/store/store.logic.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-fsr.integration.mjs` | L2 |
| 062 | Later assignment | Complete, with limits | `services/assignments.js`<br>`routes/storeAssign.js` | `scenes/store/StoreItemDetails.jsx` | `frontend-smoke/component-smoke.jsx`<br>`tests/store-fsr.integration.mjs` | L2 |
| 063 | Assignment eligibility | Complete, with limits | `utils/assignmentRules.js`<br>`services/assignments.js` | `scenes/clientMachine/clientMachine.logic.jsx` | `tests/store-audit.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | L1, L2, L8 |
| 064 | Assignment quantity | Complete | `utils/assignmentRules.js`<br>`services/assignments.js` | — | `tests/store-audit2.integration.mjs`<br>`tests/store-fsr.integration.mjs` | — |
| 065 | Assignment movement | Complete | `services/assignments.js`<br>`models/StockAllocation.js`<br>`models/StockMovement.js` | — | `tests/store-audit2.integration.mjs`<br>`tests/store-fsr.integration.mjs` | — |
| 066 | Consumable assignment exclusion | Complete | `utils/assignmentRules.js`<br>`routes/storeAssign.js`<br>`services/itemCreation.js` | `scenes/store/store.jsx`<br>`scenes/store/StoreItemDetails.jsx` | `tests/store-fsr.integration.mjs` | — |
| 067 | Assignment authorization | Complete, with limits | `routes/storeAssign.js`<br>`config/storePolicy.js`<br>`middleware/storeAuth.js` | `scenes/store/StoreItemDetails.jsx` | `tests/store-audit2.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | L4 |
| 068 | Assignment release | Complete | `services/assignments.js`<br>`routes/storeAssign.js` | `scenes/store/StoreItemDetails.jsx` | `frontend-smoke/component-smoke.jsx`<br>`tests/store-fsr.integration.mjs` | — |
| 069 | Assignment move | Complete | `services/assignments.js`<br>`routes/storeAssign.js` | `scenes/store/StoreItemDetails.jsx` | `frontend-smoke/component-smoke.jsx`<br>`tests/store-fsr.integration.mjs` | — |
| 070 | Item type filter | Complete | `utils/storeQuery.js` | `scenes/store/store.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 071 | Classification filter | Complete | `utils/storeQuery.js` | `scenes/store/store.jsx` | `tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 072 | Consumable low-stock flag | Complete | `utils/lowStock.js`<br>`services/lowStockService.js` | `scenes/store/store.jsx` | `tests/store-audit2.integration.mjs`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 073 | Consumable threshold configuration | Complete | `routes/storeAdmin.js`<br>`models/StoreSettings.js` | `scenes/store/StoreAdminDialog.jsx` | `frontend-smoke/component-smoke.jsx`<br>`tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 074 | Import consumable part number rule | Complete | `utils/importPlan.js`<br>`utils/storeValidation.js` | — | `tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 075 | Import classification rule | Complete | `utils/importPlan.js`<br>`utils/storeValidation.js` | — | `tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | — |
| 076 | Import machine validation | Complete, with limits | `utils/importPlan.js`<br>`utils/assignmentRules.js` | `scenes/clientMachine/clientMachine.logic.jsx` | `tests/store-fsr-update.unit.test.js`<br>`tests/store-fsr.integration.mjs` | L1, L8 |
| 077 | Controlled classification correction | Complete, with limits | `services/correction.js`<br>`routes/store.js`<br>`models/StockOperationRequest.js` | `scenes/store/StoreItemDetails.jsx`<br>`scenes/store/StockOperationsPanel.jsx` | `frontend-smoke/page-smoke.jsx`<br>`tests/store-fsr.integration.mjs` | L7 |
<!-- TRACE:END -->

## 4. Limits, decisions and gaps (each is one setting or a documented gap)

- **L1** "Active machine" is undefined: the register has no isActive flag. Active = client active and usageStatus not in INACTIVE_MACHINE_STATUSES (config/storePolicy.js).
- **L2** Stock with no owner (General Stock) cannot be assigned (ALLOW_GENERAL_STOCK_ASSIGNMENT).
- **L3** 020 read as: Super Admin is allowed implicitly (can grant themselves); an Administrator without the grant is refused (CAPABILITIES.import.superAdminImplicit).
- **L4** "Authorized users" for assign/release/move is not defined (NFSR-GEN-001 not supplied): any holder of the store permission (CAPABILITIES.assign).
- **L5** The supply ledger records client and part, not an individual machine; the owed view "machine" filter therefore means machine TYPE.
- **L6** "Authorized record scope" (NFSR-GEN-028 not supplied) is undefined: everyone with Store access sees all records. The hook (utils/storeScope.js) is wired to list, details, history, assignments, export and owed, and is proven by a test seam, but no real rule exists yet.
- **L7** 077: who picks the new stock code is unspecified: the requester supplies a unique code. A Super Admin approver archives the old item in the same step; otherwise it waits for a Super Admin.
- **L8** Client Machines now follows the machine master data (so all seven types can have machines). That screen was only parsed and linted, not rendered in a test; the Maintenance screen keeps its own four-type list (out of scope).
- **L9** Registering an item that starts low, or changing a threshold, does not alert (not a crossing). Admins who switched off Low-stock notifications are skipped.
- **L10** failed = invalid rows (plus rows that conflict at commit); skipped = valid but not selected, or not saved because the batch aborted. The three always sum to the row total.
- **L11** "Units on hand" counts available stock; units assigned to machines are shown separately.
- **L12** 018 names four template columns; stock code, description, machine type, owner and opening quantity are also required to register an item and were added.
- **L13** 057 says classification must be resolved "before activation": read literally, a part awaiting review is blocked from assign, move, transfer, adjustment, receipt AND supply (QUARANTINE_BLOCKS). Relax by removing names from that list. Takes effect when the migration is applied.
- **L14** A duplicate serial cannot be accepted as legacy; one record must be corrected (077). Malformed or prefix-mismatched serials can be kept with evidence.
- **L15** Rows are per owner allocation, so an item held by two owners appears once per owner (search by its serial returns both rows).
- **L16** GET /store (unpaged) is kept because Supply, Notifications and the approvals panel use it; the Store screen uses the paged GET /store/list.
- **L18** Contrast is computed from MUI default colours on the theme background (13.2:1 / 14.1:1), not measured in a browser.
- **L20** An import row for a stock code that already exists is rejected (imports register new items only, 020). Receipts, adjustments and transfers change existing items.

Global caveats

- **G1** Frontend behaviour is verified in jsdom with a mocked API (real MUI DataGrid), not in a real browser; layout, focus order on screen and screen readers are not covered.
- **G2** The NFSR-GEN-* requirements referenced by several rows were not supplied, so general non-functional rules (security baselines, retention, performance targets) cannot be traced; sensible defaults were applied and are described in the traceability document.

## 5. Additional requirements and dependencies that were necessary (and why)

| Added | Purpose | Supports |
|---|---|---|
| Machine master data (`MachineCategory`) with a stable id per category; renames keep the old name as an alias | Change machine types without code; keep history valid | 005, 021, 028, 054-056 |
| Client Machines list follows the master data | A machine must exist for every type before a part of that type can be assigned | 063, 076 |
| `assignedQuantity`, `PartAssignment`, movement `balanceScope`, paired move records | Assignment must not change ownership totals and the ledger must still reconcile | 061-069, 027 |
| Quarantine enforced in Supply as well as Store | A single shared rule ("not active until classified") | 057 |
| `StoreImportBatch` (rows stored server-side) | Commit re-validates exactly what was previewed; nothing trusted from the browser | 019, 020, 022 |
| Import merge rules and two new error codes (`DUPLICATE_STOCK_CODE_CONFLICT`, `SERIAL_FOR_JOINED_ROW`) | Honour "same SKU, separate owner allocations" on the import path | 002, 003, 019 |
| `MigrationException` queue and Super Admin resolve screen | Controlled resolution with reviewer and evidence | 051, 057 |
| `StoreSettings` (thresholds, serial-issuance block) | Configurable thresholds; block registrations while serial conflicts are open | 015, 073, 051 |
| Server-side list, export and owed endpoints behind capabilities (`config/storePolicy.js`) | Cards, paging and exports must cover all pages and be permission-checked and logged | 013, 014, 017, 024, 026 |
| Grants `store:import`, `store:export` (Super Admin only to give) | Same pattern as `schedule:*` | 017, 020 |
| Server-issued low-stock notifications (type `store`, shown as alerts) | Once per crossing, to Admins/Super Admins | 016 |
| Test seam `STORE_TEST_SEAMS=1` + `STORE_SCOPE_TEST_RULE` | Prove the record-scope hook is honoured everywhere before a real rule exists. **Never set in production.** | 017, 027 |
| Dependency `fflate` | Safe XLSX read (zip-bomb limit) and template write | 018 |
| `scripts/check-traceability.mjs` + registry | Requirements cannot be marked done without tagged tests | all |

## 6. Verification results

Commands: `npm test` (unit) · `MONGO_TEST_URI=... npm run test:store:integration` · `... npm run test:store:audit` · `npm run trace` · frontend scripts in `frontend-smoke/README.md`.
A replica set exercises transactions; a standalone server exercises the undo fallback (a failed save may leave a serial gap there; documented).

| Check | Result |
|---|---|
| Unit suite (all) | 121 tests: **118 pass**, 3 skipped (pre-existing: need the frontend beside the backend), 0 fail |
| of which Store update unit tests | 23 pass |
| `store-fsr.integration` (replica set / standalone) | 37 / 37 pass |
| `store-audit.integration` (replica set / standalone) | 23 / 23 pass |
| `store-audit2.integration` incl. 29-endpoint x 5-identity permission matrix (replica set / standalone) | 12 / 12 pass |
| Frontend: whole Store page, real MUI DataGrid, mocked API | 28 checks pass |
| Frontend: import / details / admin / consumable-lines components | 15 checks pass |
| Frontend: serial-field contrast (light and dark) | 6 checks pass (>= 5.4:1; value text 13.2:1) |
| Lint of changed frontend files (undefined identifiers, hooks) | clean |
| Traceability check | passed: 77/77 requirements registered, files exist, tagged tests found |
| Other existing integration suites | `schedule-fsr` 20/20, `schedule-nfsr-reliability` 22/22, `schedule-nfsr-security-audit` 12/12, `schedule-merged` 18 pass + 1 fail, `schedule-nfsr-performance` 5 pass + 1 fail |

**The two Schedule failures are not caused by this work:** they fail identically on the untouched original code
(`schedule-merged`: the 16:30/17:00 reminder test; `schedule-nfsr-performance`: "500 tasks in under 30 s"; likely clock/sandbox-speed dependent).
They were not investigated further because the Schedule module is outside this scope.

## 7. Outstanding issues and limits

1. **No browser test.** Layout, real focus order and screen readers are unverified (G1). Contrast is computed (L18).
2. **Migration** was tested on synthetic legacy rows, not on a copy of production data. Run the preview first and read it.
3. **Before the migration is applied** no part is quarantined and legacy parts keep their stored "Main"; the rules bite once it is applied.
4. **Scale:** list and export load all rows and filter in memory. Fine for thousands; plan an indexed query beyond that.
5. **Multi-server:** machine categories are re-read every 30 s on other instances.
6. **Maintenance screen** still hard-codes four machine types (out of scope; no Store dependency).
7. `GET /store` (unpaged) stays open to signed-in users because Supply, Notifications and the approvals panel use it (L16).
8. Several decisions (L1-L7, L13) need your confirmation; each is a single setting.

## 8. Behaviour changes to tell users

- Part registration requires Main or Spare; consumables have neither it nor a manufacturer part number.
- Direct bulk import is gone; import is preview, then confirm, and needs the Store import grant.
- Legacy parts show "Unreviewed" and cannot be moved, assigned, received, adjusted or supplied until a Super Admin classifies them (after the migration).
- A wrong machine type is fixed with a correction request, not an edit.
- Low-stock alerts now come from the server, once per crossing, using the configurable thresholds.

## 9. Rollout

1. Back up the database. 2. Deploy the backend (seeds machine categories on first start). 3. `npm run migrate:store-fsr` (preview), read it, then `-- --apply`.
4. A Super Admin clears **Store settings > Legacy data review** (registrations stay blocked while serial conflicts are open).
5. Grant `Store import` / `Store export` where needed. 6. The delivered archives contain no `.env` or `.git`; rotate any real credentials that were in the original upload.

## 10. Adding the next requirement

1. Add its row to `docs/requirements/STO-FSR.csv`. 2. Put policy in `config/storePolicy.js`, rules in a pure `utils/` module, side effects in a `services/` function inside `runAtomic`, and keep routes thin.
3. Add tests whose titles start with `[FSR-STO-nnn]`. 4. Add the registry entry. 5. `npm run trace:doc`. The check fails until all of that exists.
