# Store / Stock Requirements Update

## Scope

This update implements the ten Priority 0 Store requirements supplied in `Requirements Work.xlsx`. It preserves the existing Store registration/import, Supply form, cross-client borrowing/owed ledger, exports, and role-based access paths where they do not conflict with the new stock-control rules.

The primary design change is to separate the stable catalog identity (`StoreItem`) from owner-specific on-hand balances (`StockAllocation`). All quantity changes are represented by immutable `StockMovement` records. Approval workflows are modelled in `StockOperationRequest`; editable catalog metadata is audited in `StockItemHistory`.

## Requirement traceability

| Requirement | Implementation | Validation / enforcement |
|---|---|---|
| FSR-STO-002 — Part identity and stock-code uniqueness | `models/StoreItem.js`, `utils/normalize.js`, `routes/store.js` | `stockCode` is normalized with Unicode NFKC, trim and uppercase into `stockCodeKey`; a global unique index spans Parts and Consumables; a machine-prefixed system serial is generated separately and permanently reserved. Duplicate codes are rejected at registration, import and metadata update. |
| FSR-STO-003 — Multiple owner allocations | `models/StockAllocation.js`, `routes/store.js`, `scenes/store/StockOperationsPanel.jsx` | A single catalog item can have one General Stock allocation and one allocation per client. A compound unique index on `{ item, ownerKey }` prevents duplicate owner balances. Creating an additional allocation starts it at zero. |
| FSR-STO-006 — Controlled metadata editing | `routes/store.js` (`PATCH/PUT /store/:id`), `models/StockItemHistory.js`, Store grid editor | Description, stock code, manufacturer part number (Parts only), and Main/Spare classification are editable. Item type, machine, serial, owner and quantity fields are rejected by the metadata endpoint. Successful changes write before/after audit history. |
| FSR-STO-007 — Ownership transfer approval | `models/StockOperationRequest.js`, `models/StockMovement.js`, `routes/store.js`, `StockOperationsPanel.jsx` | Store permission users submit transfer requests with a reason. Administrator/Super Admin approval is required; self-approval, same-allocation transfer, cross-item transfer, insufficient stock and inactive destination clients are rejected. Approval posts one debit and one credit movement atomically; Pending/Rejected requests do not change stock. |
| FSR-STO-008 — Stock adjustment approval | `models/StockOperationRequest.js`, `models/StockMovement.js`, `routes/store.js`, `StockOperationsPanel.jsx` | Store permission users submit a non-zero signed integer with reason and discrepancy-evidence description. Admin/Super Admin approval is required and self-approval is blocked. Underflow is rejected; approval posts exactly one adjustment movement. |
| FSR-STO-009 — Stock receipt | `routes/store.js`, `models/StockMovement.js`, `StockOperationsPanel.jsx`, existing Store owed-stock settlement dialog | Receipts require an existing item, positive integer quantity, owner, receipt date, unique receipt reference, source reference and evidence description. Posting increments the selected allocation and creates one receipt movement. It does not silently change the owed ledger; eligible administrators are offered the existing explicit settlement dialog after the receipt posts. |
| FSR-STO-023 — Shared borrowing workflow | `routes/supply.js`, `models/Supply.js`, `models/SupplyLedger.js`, `models/StockMovement.js` | Supply remains the only borrowing workflow. A cross-client borrow writes one Supply record, one `borrowed_out` obligation ledger row and one stock issue movement in the same atomic workflow. Store does not create a second borrow path. |
| FSR-STO-029 — Mandatory item-type selection | `scenes/store/store.jsx`, `scenes/store/store.logic.jsx`, `scenes/store/store.excel.jsx`, `routes/store.js`, `models/StoreItem.js` | Registration and import require explicit `Part` or `Consumable`; the table displays item type. The backend schema has no implicit default for new records. |
| FSR-STO-031 — Consumable registration | Store registration/import flow, `routes/store.js`, `models/StoreItem.js`, `StockAllocation`, `StockMovement` | A Consumable requires stock code, description, machine type, owner allocation and a non-negative integer opening quantity. The backend creates the system serial and an opening movement. |
| FSR-STO-032 — Manufacturer P/N exclusion for Consumables | Store registration/editor/import and `routes/store.js` | The Consumable form/import does not send a manufacturer part number. Create and metadata APIs reject the presence of either manufacturer-part-number key for Consumables, even when the submitted value is empty. |

## Main API changes

- `GET /store` — returns catalog items joined to owner allocations; each allocation appears as a row with a stable `itemId` and `allocationId`.
- `POST /store` and `POST /store/bulk` — create Part/Consumable catalog items, their first allocation and opening movement.
- `POST /store/:id/allocations` — creates another zero-balance owner allocation.
- `PATCH /store/:id` and `PUT /store/:id` — metadata-only update; inventory identity and balance fields are rejected.
- `GET /store/:id/history` — returns metadata audit and movement history.
- `POST /store/requests` — creates a transfer or adjustment request.
- `GET /store/requests` — returns the current user's requests; Administrator/Super Admin roles can view the review queue.
- `PATCH /store/requests/:id/approve` and `/reject` — Admin/Super Admin review, with self-review prohibited.
- `POST /store/receipts` — posts a receipt movement.
- `PATCH /store/:id/quantity` — intentionally returns `409 APPROVAL_REQUIRED`; direct quantity mutation is no longer supported.
- `POST /supply` — existing shared Supply flow now selects/debits an owner allocation and writes the corresponding stock issue movement. Supply spreadsheet templates use the system serial as the inventory identifier; legacy “Part Number” headers remain accepted as an import alias.

## Roles and access mapping

The implementation maps the existing authorization model as follows:

- `store` permission: register/import items, update metadata, create owner allocations, submit transfers/adjustments, record receipts, view own requests and item history.
- `administrator` / `superadmin`: review all transfer/adjustment requests and approve/reject them. The requester cannot review their own request.
- `superadmin`: may delete an unused empty item, consistent with the prior Store access model. Items with on-hand stock, operational movements, metadata history, Supply activity or operation requests cannot be deleted.
- Existing Supply permission and cross-client borrowing role checks are retained.

## Migration and deployment

1. Back up the MongoDB database before deployment.
2. Install the backend dependencies with `npm ci`.
3. Configure the backend as before and use a MongoDB replica set in production. A one-node replica set is suitable for a single-server deployment.
4. Run `npm run migrate:store` once before exposing the new Store workflows. The migration is idempotent and retains existing Store item IDs and serials while creating owner allocations and migration-opening movements.
5. Legacy records from the previous Parts-only Store module are assigned `itemType: "Part"`. A legacy manufacturer part number is **not** copied into `stockCode`; that would conflate two different identifiers. The migration reports `needsStockCodeReview`; use the metadata editor to assign each real stock code before relying on stock-code search or new cross-owner allocations for that record.
6. Start the backend and deploy/rebuild the frontend source in `frontend_src/src` using the host application's existing frontend build pipeline.
7. Run `npm test` in the backend. The Store unit tests do not require a live MongoDB connection; request/transaction integration checks still require a configured test database and are not represented as having been run in this source-only bundle.

The server additively creates indexes for the Store models on startup (it does not synchronize/drop unrelated pre-existing indexes). Review startup logs for unique-index build failures before using production data.

## Explicit gaps, assumptions and decisions still required

1. **Referenced requirements not included:** the workbook references FSR-STO-040, FSR-STO-045, FSR-STO-030, FSR-STO-033, FSR-STO-001 and FSR-STO-004, but their specification text was not supplied. This update does not invent behavior for those references. They must be obtained and checked before claiming completeness across the wider Store scope.
2. **Evidence files vs evidence descriptions:** the requirements say “evidence” for adjustments/receipts but do not define attachment types, file size/count limits, retention, storage provider or malware scanning. The current implementation captures a mandatory 3–500 character evidence description; it does not upload evidence files. Confirm whether actual attachments are required and specify their controls.
3. **Receipt approval:** the workbook specifies who receives stock and the receipt fields, but does not state that receipts require approval. Receipts therefore post immediately for Store-permission users and create one movement. Owed-stock repayment remains a separate explicit administrator action after receipt; it is never auto-applied. Define a review step if receipt approval is expected.
4. **Client deactivation/offboarding:** new allocations and receipt destinations are limited to active clients. Transfers out of an inactive client's existing allocation remain possible, while transfers into it are blocked. The client-management workflow does not yet expose an `isActive` control. Confirm the desired offboarding policy, including whether deactivation should require transfer-out of every residual balance.
5. **Supply issue reversals/returns:** posted Supply entries now create immutable stock movements. Deleting such an entry is blocked until a stock return/reversal workflow and corresponding obligation-ledger treatment are defined. Legacy Supply entries with no stock movement retain their prior delete behavior. Define the return, cancellation, partial return and correction rules before enabling reversals.
6. **Receipt reference semantics:** `receiptReference` is globally unique across receipts; `sourceReference` is captured but not constrained to be unique. Confirm whether uniqueness should instead be scoped by supplier, owner, date or source document type.
7. **System serial format:** serials use the machine-specific PREFIX-NNNN sequence in FSR-STO-037–040; permanent reservations prevent reuse.
8. **Machine-type catalogue:** the implementation reuses the existing seven machine types already present in the application. Confirm whether new machine types should be configurable rather than code-defined.
9. **Classification on Consumables:** Main/Spare classification remains relevant to Parts. Consumables retain the schema's default classification value but do not expose a classification control. Specify a consumable-specific classification only if the business needs one.
10. **Concurrency and atomicity:** multi-document posting uses MongoDB transactions when available. The existing transaction helper has an undo-based fallback for standalone MongoDB, but that fallback cannot guarantee crash-safe atomicity. Use a replica set in production and review backup/recovery procedures.
11. **Legacy stock codes:** existing records do not contain the newly required stock code. The migration deliberately does not infer stock codes from manufacturer part numbers. Those records require verified stock-code entry before full identity compliance is achieved.

## Verification boundary

The source bundle has been checked for JavaScript syntax (`node --check`) and frontend JSX transpilation. A dependency installation attempt was interrupted by the execution time limit; therefore a complete runtime test suite, live MongoDB transaction exercise, frontend production build, and browser QA were not completed in this environment. They must be run in the target development/deployment environment before release.
