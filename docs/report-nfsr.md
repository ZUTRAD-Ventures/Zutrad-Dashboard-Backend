# Report module: non-functional requirements (NFSR-REP-001 … 010)

This page says how each requirement is met, how to verify it, and what still has to be
done outside the code (infrastructure and manual checks). Keep it up to date when the
Report module changes.

## 1. Traceability: requirement → how it is verified

`npm test` runs every automated test. Each test title starts with the requirement ID it
verifies, and `tests/report-nfsr.test.js` fails if an ID below has no test.

| ID | Requirement | Where it is implemented | Verified by |
|---|---|---|---|
| NFSR-REP-001 | Role-based authorization | `routes/report.js` (`requireReportAccess`, `requireReportSubmission`, `requireSuperAdmin`, `scopeFilter`), `middleware/auth.js` (`loadActiveUser`) | tests/report-nfsr.test.js (NFSR-REP-001 tests), tests/report-requirements.test.js |
| NFSR-REP-002 | Input and file security | `utils/reportInput.js`, `utils/fileVerification.js`, `utils/malwareScan.js`, upload handling in `routes/report.js` | tests/report-nfsr.test.js (NFSR-REP-002 tests), tests/report-utils.test.js |
| NFSR-REP-003 | Transport and stored-data protection | `utils/security.js`, `utils/httpErrors.js`, `server.js`, token read from headers only in `middleware/auth.js`; HTTPS itself is a deployment setting (section 2) | tests/report-nfsr.test.js (NFSR-REP-003 tests); manual check in section 5 |
| NFSR-REP-004 | Data integrity and consistency | atomic updates and file cleanup in `routes/report.js`, `utils/reportIntegrity.js`, `scripts/check-report-integrity.js`, `GET /reports/integrity` | tests/report-nfsr.test.js (NFSR-REP-004 tests) |
| NFSR-REP-005 | Performance (p95 ≤ 2 s) | paged list (`parsePaging`), indexes in `models/Report.js`, `scripts/benchmark-reports.js` | tests/report-nfsr.test.js (NFSR-REP-005 tests) for paging and indexes; benchmark run in section 6 for the measurement |
| NFSR-REP-006 | Reliability and recovery | `utils/httpErrors.js` (clear 503 messages), backup plan in section 3 | tests/report-nfsr.test.js (NFSR-REP-006 tests); restore test in section 3 |
| NFSR-REP-007 | Accessibility (WCAG 2.2 AA) | `src/scenes/reports/reports.jsx`, `reports.logic.jsx` | markers in tests/report-nfsr.test.js (NFSR-REP-007 tests); manual plan in section 4 |
| NFSR-REP-008 | Browser compatibility, 320 px | `src/scenes/reports/reports.jsx` | markers in tests/report-nfsr.test.js (NFSR-REP-008 tests); manual plan in section 5 |
| NFSR-REP-009 | Auditability | `models/AuditLog.js` (append-only), `audit()` calls in `routes/report.js`, `jobs/archiveReports.js`, `GET /reports/:id/history`, `GET /reports/audit` | tests/report-nfsr.test.js (NFSR-REP-009 tests) |
| NFSR-REP-010 | Maintainability and testability | this page, `package.json` scripts, `tests/` | tests/report-nfsr.test.js (NFSR-REP-010 tests) |

Other requirements also covered by the existing tests: FSR-REP-001 … 014 in
`tests/report-requirements.test.js` and `tests/report-utils.test.js`.

## 2. Build, run and deploy

```bash
npm install            # once
npm test               # all automated tests (no database needed)
npm start              # run the API (node server.js); npm run dev for auto-restart
npm run check:reports  # integrity check: missing / orphaned files, inconsistent records (read-only)
npm run benchmark:reports -- --seed   # performance test data, see section 6
```

Environment variables (`.env`, never committed):

| Variable | Purpose |
|---|---|
| `MONGO_URI` | database connection |
| `JWT_SECRET` | signs login tokens; long and random |
| `NODE_ENV=production` | turns on the HTTPS requirement |
| `REQUIRE_HTTPS` | `true` forces it; `false` switches it off on purpose (local testing only) |
| `TRUST_PROXY` | `1` when a proxy or load balancer terminates TLS in front of the app, so the app can tell the visitor used HTTPS |
| `CORS_ORIGINS` | comma-separated front-end addresses allowed to call the API, e.g. `https://app.example.com` |
| `CLAMAV_HOST`, `CLAMAV_PORT` | the malware scanner; without it, submissions with attachments are refused |

HTTPS (NFSR-REP-003) is only real when the deployment provides TLS: put the API and the
front end behind HTTPS (a reverse proxy such as nginx, or the hosting platform's
certificate), set `NODE_ENV=production`, `TRUST_PROXY`, and `CORS_ORIGINS`. The API then
refuses plain-HTTP calls and sends `Strict-Transport-Security`.

Uploaded files live in `../uploads/reports`, outside the code folder and never served as
static files; they are only reachable through `GET /reports/:id/files/:storedName`, which
checks the caller's permission and scope. Restrict that folder to the account that runs
the app (for example `chmod 700`) and encrypt the disk or volume.

## 3. Backup and recovery (NFSR-REP-006, NFSR-GEN-015)

| Target | Value |
|---|---|
| RPO (most data you can lose) | one hour |
| RTO (time to be running again) | four hours |
| Backup rotation | a daily full backup kept for 35 days |

A daily backup alone cannot meet a one-hour RPO. Combine them:

- **Database**: turn on continuous or point-in-time backup (MongoDB Atlas "Continuous Cloud
  Backup", or oplog backups on a self-hosted replica set), or take a backup every hour.
  Keep a daily full backup for 35 days and delete older ones.
- **Files**: copy `../uploads/reports` at least hourly (for example `rsync` or a volume
  snapshot), keeping the same 35-day daily rotation. A report and its files must be restored
  from the same point in time.
- Store backups in a different place from the live data and encrypt them.

Example daily job on a self-hosted server (adapt the paths and storage):

```bash
#!/usr/bin/env bash
set -euo pipefail
STAMP=$(date +%F)
DEST=/backups/zutrad
mkdir -p "$DEST"
mongodump --uri "$MONGO_URI" --archive="$DEST/db-$STAMP.gz" --gzip
tar -czf "$DEST/uploads-$STAMP.tar.gz" -C /srv/zutrad uploads
find "$DEST" -type f -mtime +35 -delete     # 35-day rotation
```

**Restore test** (must be completed, and the date and result recorded below, before the
first production release, then repeated every quarter):

1. On a separate machine, restore the newest database backup: `mongorestore --uri "$TEST_URI" --gzip --archive=db-<date>.gz`.
2. Restore the matching `uploads-<date>.tar.gz` to the test server's `uploads` folder.
3. Start the API against the test database and run `npm run check:reports`. It should
   report no problems, or only the files created after the backup time.
4. Sign in, open a recent report and download one attachment.
5. Record how long steps 1–4 took (must be within four hours) and how old the newest
   restored data was (must be within one hour).

| Date | Done by | Backup used | Time taken | Newest data age | Result |
|---|---|---|---|---|---|
| _not yet performed_ | | | | | |

When report or file storage is down, the API answers with a clear 503 message and does not
report the submission as successful (verified by the NFSR-REP-006 tests).

## 4. Accessibility test plan (NFSR-REP-007, WCAG 2.2 Level AA)

Fixed in the code: every control has a name (search box, icon buttons, status filters,
file picker), the "Create New Report" header and the file picker work with the keyboard,
status filters announce which one is selected, the result count is announced, status chips
carry the status as text (not only colour), text contrast was raised to at least 4.5:1,
dialogs and forms are usable from 320 px.

Still to be done by a person, because it needs a browser and assistive technology.
Record each result:

1. **Keyboard only** (no mouse): create a report with an attachment, search, change the
   status filter, open details, approve and reject (as a Super Admin), withdraw, export CSV.
   Every step must be reachable with Tab / Shift+Tab / Enter / Space / Esc and the focus
   must always be visible and never hidden behind another element (WCAG 2.4.7, 2.4.11).
2. **Screen reader**: NVDA with Firefox or Chrome, and VoiceOver with Safari. Check that
   form fields are announced with their labels, that an invalid field and the form error
   are announced when submitting, that the toast messages are announced, and that dialogs
   announce their title.
3. **Automated scan**: run axe DevTools or Lighthouse on the Reports page. No serious or
   critical issues.
4. **Contrast**: check any colour you add with a contrast checker (4.5:1 for text,
   3:1 for large text and icons) in both dark and light mode.
5. **Zoom / reflow**: 200% zoom and a 320 px wide window must not need sideways scrolling
   (WCAG 1.4.10).

## 5. Browser and device test plan (NFSR-REP-008)

Test the latest two stable versions of Chrome, Edge, Firefox and Safari, and screen widths
from 320 px up (use the browser's device mode, plus one real phone for Safari on iOS).

Primary workflows to run in each: sign in → create a report (with and without optional
numbers, with an attachment) → duplicate-number warning and confirm → search and filter →
open details and download a file → correct, withdraw and resubmit → approve and reject →
export CSV. Record browser, version and result.

Also confirm in the deployed environment (NFSR-REP-003): the site and API load only over
HTTPS (`http://` is refused or redirected by the proxy), the browser shows no mixed-content
warning, and the application log contains no tokens or passwords.

## 6. Performance benchmark (NFSR-REP-005)

Target: 95% of list, search, filter and detail requests within 2 seconds with 10,000
reports and 50,000 attachment records and 50 users at once.

```bash
npm run benchmark:reports -- --seed                    # on a TEST database
npm run benchmark:reports -- --run --token=<JWT>       # 50 users, 60 s, saves benchmark-results-<date>.json
npm run benchmark:reports -- --cleanup
```

Keep the result file with the release notes; it records p50/p95/p99, the error rate and the
environment. Run it on hardware like production. The list is paged (100 per page by
default) so the size of a response does not grow with the number of reports.

| Date | Environment | p95 | Error rate | Result |
|---|---|---|---|---|
| _not yet performed_ | | | | |

## 7. Audit trail (NFSR-REP-009)

- Actions recorded (actor, report id, action, time, details): submit, approve, reject (with
  reason), correct, withdraw, resubmit, archive (manual and automatic), legal hold, retention
  class change, deletion request / approval / cancel, attachment download, export, and any
  files left behind after a permanent deletion.
- Records can only be added: the application refuses every update or delete of an audit
  record. People with direct access to the database must be controlled by database
  permissions.
- Reading: `GET /reports/:id/history` shows the history of one report to anyone who may see
  that report (so staff see their own); `GET /reports/audit` (Super Admin only) searches the
  whole trail, including reports that were permanently deleted.
- Audit records are kept when a report is deleted, and follow the same retention rules as
  the report (NFSR-GEN-014).
- An audit entry is written after the change it describes is saved, and a failure to write
  it is logged without undoing the change. Watch the application log for `[reports audit]`.

## 8. Known limits

- CSV export protects spreadsheet users by putting an apostrophe in front of any value that
  starts with `=`, `+`, `-` (other than a plain number) or `@`. Such a value is therefore not
  byte-for-byte identical in the CSV. Leading zeros and other punctuation are unchanged, but
  Excel itself may still drop leading zeros when it opens a CSV: import the column as text.
- The integrity check treats a stored file younger than one hour as possibly still being
  uploaded, not as an orphan.
