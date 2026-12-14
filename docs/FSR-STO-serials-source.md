> **Update:** where this document's decisions conflict with FSR-STO-050 (import raises the counter) and FSR-STO-051 (no silent renumbering), see `FSR-STO-update-traceability.md` section 3. Those requirements win.

> Historical input traceability from the independent serial update. The authoritative integrated decisions and current paths are in `FSR-INTEGRATION-TRACEABILITY.md`; this document describes the serial-only branch before allocation architecture was merged.

# Store serial numbers: FSR-STO-033, 037 – 047

Status of this change, how each requirement is met, what had to be added that the
requirements do not state, and what still needs a decision.

**Verification status.** The serial rules (format, prefixes, allocation, skipping
used numbers) have 14 passing unit tests (`npm test`, file `tests/serial.test.js`).
All edited files parse. The database-backed behaviour (transactions, unique keys,
the routes) is covered by `tests/store-serial.integration.mjs`
(`npm run test:store:serials`, needs MongoDB, ideally a replica set). **That file
has not been run yet**: the environment this was built in had no MongoDB and no
installed dependencies. Run it before release.

## 1. Traceability

| Requirement | How it is met | Where |
|---|---|---|
| FSR-STO-033 identify a consumable by serial; part number blank | New `itemType` (`part` / `consumable`). A consumable cannot carry a part number (create, import, edit all refuse one). Lists, search, details and Supply selection show and use the serial. `GET /store?serial=MC-0042` and the page search treat a full serial as an exact match, so it returns one record. Owed-stock matching moved from part number to serial. | `models/StoreItem.js`, `routes/store.js`, `store.logic.jsx`, `supply.owed.jsx`, `supply.jsx` |
| FSR-STO-037 PREFIX-NNNN, ≥4 digits, grows after 9999 | `formatSerial` / `parseSerial`; `MC-9999` → `MC-10000`. Non-canonical forms (`MC-42`, `MC-00042`, `MC-0000`) are rejected. | `utils/serialFormat.js` |
| FSR-STO-038 prefix by machine type | One registry: Macsa ID MC, BestCode BC, Sojet SJ, Savema SVM, HITACHI HT, EIDOS ED, MARKEM IMARJE MI. Startup fails if two machines share a prefix. A model validator checks prefix = machine on create. | `config/machineTypes.js` |
| FSR-STO-039 one sequence per prefix, shared by parts and consumables | One counter document per prefix (`serial:MC`), used by both kinds. Other prefixes are untouched. | `utils/serial.js` |
| FSR-STO-040 server-side, no duplicates under concurrency | Atomic `$inc` on the counter + a permanent reservation row whose `_id` is the serial + the unique index on the Store record, all in one transaction (`runAtomic`). | `routes/store.js`, `utils/serial.js`, `models/SerialReservation.js` |
| FSR-STO-041 read-only next-expected serial on the form | `GET /store/next-serial?machine=` previews it (reserves nothing). The form field is `readOnly` (focusable, `aria-readonly`), with colours giving ≥ 8:1 contrast in both themes (computed from theme tokens, not measured in a browser). | `routes/store.js`, `store.jsx`, `store.logic.jsx` |
| FSR-STO-044 reject client-submitted serial | `POST /store` returns 400 `SERIAL_NOT_ALLOWED` if the body has a `serialNumber` key at all (even blank), and creates nothing. | `routes/store.js` |
| FSR-STO-045 immutable serial, every role | `PUT /store/:id` no longer passes `req.body` to the database (it was a mass-assignment hole); only an allow-list of fields is applied. A changed `serialNumber`, `refNo`, `machine` or `itemType` returns 400 for every role. The model also refuses any query-style update of those fields. | `routes/store.js`, `models/StoreItem.js` |
| FSR-STO-046 never reissue, even after archive | Every serial ever issued has a permanent, append-only reservation. Deleting a Store record leaves it. Allocation skips reserved numbers even if the counter were wound back. | `models/SerialReservation.js`, `utils/serial.js` |
| FSR-STO-047 keep an import serial that fits | Import rows may carry a serial; it is kept if canonical and carrying the row's machine prefix, else the whole import is refused with the row named. Blank rows are numbered by the server in row order. An import is all-or-nothing. The Excel parser shows the same problems before upload. | `routes/store.js` (`/bulk`), `store.excel.jsx` |

## 2. Additions the requirements depend on but do not state

Each is the smallest rule needed; please confirm or replace.

1. **Consumable record type** (needed by 033, 037, 039). The system had no
   consumables. Added `itemType` with default `part`, so every existing record
   stays a part. Needs: confirm consumables belong in the Store collection and
   what other fields they need (unit of measure? no low-stock rule?).
2. **Machine type is fixed once a record is saved** (needed by 038, 045). A
   serial's prefix is the machine's, and a serial cannot be renumbered, so
   changing the machine would leave a wrong prefix. Edits that change it are
   refused. If staff must be able to correct a wrong machine, that needs a
   defined process (for example, archive and re-register).
3. **`itemType` is fixed once saved** (needed by 033). Switching would change
   whether a part number is allowed.
4. **Permanent reservation collection** (needed by 040, 046). Required because
   the Store can hard-delete records today, which would otherwise free a serial.
5. **Permissions.** `GET /store/next-serial` uses the existing `store`
   permission, the same as adding a record. No new permission was invented.
6. **Frontend machine list.** The Store page offered 4 machine types while the
   backend already had 7. All 7 are now offered (tabs scroll), otherwise
   HITACHI, EIDOS and MARKEM IMARJE could not be registered or get serials.
7. **Owed-stock lookup keyed by serial** (needed by 033). The backend ledger was
   already keyed by serial, but the Store and Supply screens still matched and
   repaid by part number, which the API no longer returns. With consumables
   (blank part number) it could not work, so the screens now use the serial.
   Supply's form no longer asks for a part number (the backend ignored it).

## 3. Ambiguities, conflicts and gaps — decisions needed

1. **Existing records have old-style serials (e.g. `SN-1001`).** 037/038 say
   *every* serial follows the format; 045 says serials are never renumbered.
   These conflict for legacy data. Nothing runs automatically. A migration is
   provided and is a dry run by default:
   `npm run migrate:store-serials` (report only) /
   `node scripts/migrate-store-serials.js --apply`.
   It renumbers non-conforming records, keeps the old value in
   `legacySerialNumber`, and rewrites the same serial on Supply entries and
   owed-ledger rows, writing an old→new CSV. **Decide whether to renumber,
   or to leave legacy serials as they are** (the format check applies only
   to newly created records, so the app works either way). Back up first.
   Printed labels, documents and client-side records that quote old serials
   would need reconciling.
2. **"Archived" has no meaning in the Store yet.** 046 refers to archiving
   (and lists FSR-STO-010, not provided). The Store only deletes. Reservations
   cover both cases, but no archive feature was built.
3. **Machine name.** The requirement says "Markem-Imaje"; the stored name is
   "MARKEM IMARJE" (probably a typo). Renaming it would touch Client machine
   records, so only the prefix (MI) was mapped. Decide whether to correct the
   spelling (one row in `config/machineTypes.js` plus a data migration).
4. **Does importing MC-0120 move the counter?** The 039 example does not say.
   Chosen: no. Generated serials skip any number already used, so the
   sequence continues 0042, 0043 … and passes 0120 without reusing it.
5. **"Continuous" sequence versus failed saves.** On a replica set a failed
   save rolls the counter back, so there are no gaps. On a standalone MongoDB
   (no transactions) a failed save leaves a gap, although duplicates are still
   impossible. Production should run a replica set (the server already warns).
6. **Is `serial === ""` "submitted"?** Treated as submitted (rejected). The
   import endpoint is the only place a serial is accepted; confirm that is the
   intended boundary (047 implies yes). It is superadmin-only, as before.
7. **Re-importing a file with blank serials adds the rows again** (they have no
   identity to match). Rows that carry serials are still detected as duplicates.
   Say if a different duplicate key (for example part number + machine +
   description) is wanted.
8. **Requirements referenced but not provided:** FSR-STO-005, 006, 010, 018,
   031; FSR-SUP-033; NFSR-STO-007; NFSR-GEN-005. Work touching them (Supply
   selection beyond serial lookup, archive, edit rules, mass-assignment
   standard) could not be checked. The Supply *import* (`supply.excel.jsx`)
   still asks for a part number and was left unchanged; it needs the same
   serial treatment once FSR-SUP-033 is available.
9. **Accessibility evidence.** 4.5:1 contrast is met by design (computed values
   above); no screen-reader or browser audit was done.

## 4. Extending it

* New machine type: add one row to `config/machineTypes.js` and
  `src/utils/serial.jsx`. Model, generator, import checks, next-serial endpoint
  and tabs follow.
* New record kind that shares serials: add it to `ITEM_TYPES` and call
  `allocateSerials` / `reserveSerials` in its create route.
* Another numbering rule: change `utils/serialFormat.js` only; it has no
  database or framework imports.

## 5. Release steps

1. Deploy backend; on start it creates the counters and the reservation collection.
2. Decide item 1 above. If renumbering: back up, run the migration dry run,
   review the CSV, then `--apply`.
3. If legacy serials are left as they are, run
   `node scripts/migrate-store-serials.js --reserve-only` once. It renumbers
   nothing; it only makes serials that already fit the format permanent, so they
   stay protected if their record is later deleted. (Until then, allocation
   still skips serials held by live Store records.)
4. Run `npm test`, then `npm run test:store:serials` against a test replica set.
5. Deploy the frontend.

## 6. Breaking changes for API users

* `POST /store` with a `serialNumber` → 400.
* `PUT /store/:id` ignores fields outside `partNumber`, `machinePart`,
  `quantity`, `client(Id)`; changing serial/refNo/machine/itemType → 400.
* `POST /store/bulk`: `serialNumber` now optional; invalid or already-used
  serials → 400 / 409 for the whole request.
* `GET /supply/owed` and `/supply/owed/repay` are unchanged (already serial-based).
