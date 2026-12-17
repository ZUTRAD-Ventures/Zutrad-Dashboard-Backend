> **Status:** all NFSR-SUP code is implemented; the owner-run verification steps (Atlas, Chrome, nginx, ClamAV, user study) are still open. Current status, test results and next steps are in the `_development` folder (kept next to this backend folder): start with `_development/HANDOVER.md`. The old "Checkpoint 003/006" warning that used to be here was superseded and is kept for history in [docs/CHECKPOINT_STATUS.md](docs/CHECKPOINT_STATUS.md).

# Zutrad Backend

Zutrad Backend is the Node.js/Express API for managing clients, maintenance logs, reports, store items, supply entries, and calendar events for the Zutrad platform.

## Features

- Authentication and role-based access control
- Client and machine management
- Maintenance logging and completion tracking
- Report submission (optional Line/Invoice/PO/Waybill numbers, up to 10 verified attachments), Super Admin approval and rejection (mandatory reason, submitter notified), withdrawal, history with status filters and scoped search, details and audited attachment downloads, 90-day archiving, and two-person permanent deletion with retention and legal-hold checks
- Store catalog and owner-specific stock allocations, Parts/Consumables, metadata history, approved transfers/adjustments, receipts, and movement audit trails
- Supply management with file attachments, allocation-based stock deduction, and cross-client borrowing through the shared "owed" ledger
- Schedules: tasks assigned by administrators, completed rows archived after 21 days
- Calendar event management
- MongoDB persistence with Mongoose

## Tech Stack

- Node.js
- Express.js
- MongoDB with Mongoose
- JSON Web Tokens (JWT)
- Multer for file uploads
- CORS and dotenv support

## Prerequisites

- Node.js 18+
- MongoDB instance
- npm

## Environment Variables

Create a .env file in the project root with values such as:

```env
PORT=5000
MONGO_URI=mongodb://localhost:27017/zutrad
JWT_SECRET=your_secret_key

# Malware scanning of report attachments (ClamAV daemon, clamd).
# Without CLAMAV_HOST, submissions that include attachments are refused.
CLAMAV_HOST=127.0.0.1
CLAMAV_PORT=3310

# Optional: report retention after a report reaches a terminal status
# (defaults shown; confirm against the approved NFSR-GEN-014 schedule).
REPORT_RETENTION_OPERATIONAL_DAYS=730
REPORT_RETENTION_TAX_DAYS=2190
```

clamd must allow files up to the 100 MB attachment limit: set `StreamMaxLength 100M` in `clamd.conf` (the default is 25M).

## Installation

```bash
npm install
```

## Store allocation migration

Before deploying this Store/Stock update to an existing database, back up MongoDB and run the idempotent migration once:

```bash
npm run migrate:store
```

The migration preserves existing item IDs and serials, creates owner allocations and opening movements, and reports legacy items that need a verified stock code. Do not copy a manufacturer part number into the stock-code field without business confirmation. Production should use a MongoDB replica set for crash-safe multi-document atomicity.

See [`docs/FSR-STO-traceability.md`](docs/FSR-STO-traceability.md) for requirement mapping, API changes, deployment notes, assumptions, and unresolved decisions.

## Create the first accounts

Nothing personal is stored in the code. Run the seed script with your own emails and ONE shared password:

```bash
npm run seed          # same as: node seed.js
```

It asks for an email for each role (Super Admin, Administrator, Engineer, Management; press Enter to skip a role) and then for the password (hidden, typed twice). It shows which database it will write to and asks you to confirm.
Existing accounts are left alone; add `--reset-passwords` to set the shared password on accounts that already exist, `--yes` to skip the confirmation.
To avoid the questions, set `SEED_EMAIL_SUPERADMIN`, `SEED_EMAIL_ADMINISTRATOR`, `SEED_EMAIL_ENGINEER`, `SEED_EMAIL_MANAGEMENT` and `SEED_PASSWORD` in your local `.env` (never commit `.env`).


## Running the Server

Start the backend in development mode:

```bash
npm run dev
```

Or run it directly:

```bash
npm start
```

## Project Structure

```text
config/         Database connection setup
middleware/     Auth middleware and access control
models/         Mongoose schemas
routes/         API route handlers
services/       Business logic (supply, store, imports, stock, ...)
utils/          Shared helpers
jobs/           Background jobs (schedule/report archivers, supply expiry and file sweep)
scripts/        Maintenance, seeding, migration and benchmark scripts
  benchmarks/   Timed performance checks (npm run benchmark:*)
  migration/    Read-only inspector for a restored production copy (+ output/)
tests/          Automated tests (npm run test:*)
docs/           Requirement traceability, GUIDE.md (local run), archive/ (old notes)
seed.js         Creates the starter accounts (your emails, shared password; see above). Tests reference it: keep in the root
zutrad_seed_report.json  Output of scripts/seed-zutrad-demo.mjs, read by 3 scripts - keep in the root
run-all-tests.ps1        Windows launcher for the full owner test run (logs go to ../_development/owner-results)
server.js       Application entry point
```

## Main API Areas

- Auth: login, signup, profile, settings, and user management
- Clients: create, update, delete, and manage client machines
- Maintenance: create and complete maintenance logs
- Reports: submit and moderate reports
- Store: manage stock items, bulk import (`POST /store/bulk`)
- Supply: create supply entries (reduces store stock by serial number), upload files, track and repay owed stock (`/supply/owed`, `/supply/owed/repay`)
- Schedules: `/schedules` (administrators and superadmins only)
- Calendar: manage calendar events

## Notes

- File uploads are stored under the uploads directory.
- Some routes require authentication and/or admin/superadmin privileges.
- The API uses JSON responses and supports multipart uploads for file-based features.

## Reports module rules

- Opening the module needs the `reports` page permission; submitting needs the separate `reportSubmit` permission. Both are re-read from the database on every request. Super Admins hold every page permission implicitly.
- Administrators and Super Admins see all reports; everyone else sees only their own.
- Attachments: up to 10 files, 100 MB each, 250 MB total; PDF, PNG, JPEG, DOCX, XLSX. File content is verified (not just the extension) and scanned by ClamAV; only files that scan clean are listed or downloadable.
- Statuses: Pending, Approved, Rejected, Withdrawn (terminal except Pending). `archived` is a separate read-only flag. Correcting a Pending report bumps `version` and invalidates earlier review entries.
- Approval: Super Admin only, never the submitter, Pending only, body must include `{ "confirmed": true }`; recorded atomically once.

### Upgrading an existing database

```bash
npm run migrate:reports
```

Grants `reportSubmit` to everyone who already has `reports`, backfills report fields, and (if `CLAMAV_HOST` is set) scans attachments saved before scanning existed. Unscanned legacy attachments stay hidden.

## Tests

```bash
npm test
```


## Report API (FSR-REP-006 to 010)

| Route | Who | Purpose |
| --- | --- | --- |
| `GET /reports?status=&q=` | Report access | History. `status`: all, pending, approved, rejected, withdrawn, archived. Staff see only their own reports; Admins and Super Admins see all. `all` and the status filters exclude archived reports. `q` searches within the same scope. |
| `GET /reports/summary?q=` | Report access | Status totals over the same scope (archived counted only under `archived`). |
| `GET /reports/:id` | Report access | Details; out-of-scope ids return 404. |
| `GET /reports/:id/files/:storedName` | Report access | Download a clean attachment from an in-scope report; each download is audit-logged. |
| `PATCH /reports/:id/reject` | Super Admin, not the submitter | Reject a Pending report; body `{ reason }` is mandatory; the submitter gets a notification after commit. |
| `PATCH /reports/:id/archive` | Super Admin | Archive a terminal report (also automatic 90 days after it became terminal). |
| `PATCH /reports/:id/legal-hold` | Super Admin | `{ active, reason }`. |
| `PATCH /reports/:id/retention-class` | Super Admin | `operational` or `tax_accounting`. |
| `POST /reports/:id/deletion-request` | Super Admin | `{ reason }`; archived, past retention, no hold. |
| `POST /reports/:id/deletion-approve` | A different Super Admin | Deletes the report and its files; `AuditLog` entries remain. |
| `POST /reports/:id/deletion-cancel` | Super Admin | Cancels a pending request. |

`DELETE /reports/:id` no longer exists: normal use archives, never deletes.
After deploying, run `npm run migrate:reports` once to backfill `closedAt` and the retention class on existing reports.

### Additions (FSR-REP-011 to 014)

| Route | Who | Purpose |
| --- | --- | --- |
| `GET /reports/export?status=&q=` | Admin / Super Admin, or staff with the `reportExport` permission | CSV of the current list (same filters and scope). Each export is audit-logged. Only a Super Admin can grant `reportExport`. |
| `PATCH /reports/:id` | Submitter | Correct a Pending report. Replaced values are kept in `revisions`, the version increases, and the correction is audited. |
| `PATCH /reports/:id/withdraw` | Submitter | Withdraw a Pending report (optional `reason`). Terminal status, audited, reviewers notified. |
| `POST /reports/:id/resubmit` | Submitter of a Rejected report | Creates a new report linked by `resubmissionOf`; the original is untouched; one resubmission per rejection. |

- Approve and reject must send the `version` the reviewer read; a stale version is refused.
- Duplicate Invoice / PO / Waybill numbers for the same client return `409` with `code: "DUPLICATE_REFERENCE"`. Repeat the request with `confirmDuplicates: true` to save anyway.
- Stored notifications (shared inbox, `GET /schedules/notifications`): `report_submitted` to each eligible Super Admin except the submitter, `report_approved` / `report_rejected` to the submitter, `report_withdrawn` to reviewers. They are written only after the change is saved.

## Schedule: non-functional requirements (NFSR-SCH-001 to 011)

See `docs/NFSR-SCH-traceability.md` for what was built for each requirement and which test proves it.
Run the Schedule tests with `npm run test:schedule` (set `MONGO_TEST_URI`; use a replica-set URI to test the real transaction path).
Production MongoDB should be a replica set (Atlas qualifies) so Schedule saves are true transactions.

