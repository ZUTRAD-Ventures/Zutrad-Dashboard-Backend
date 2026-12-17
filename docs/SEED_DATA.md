# Sample data seed (Reports, Schedule, Supply, Store)

`npm run seed:data` (or `node scripts/seed-data.mjs`) fills an empty or partly filled database with sample data you can click through.

## Before you run it
- Accounts must already exist (`node seed.js`). This seed never creates, edits or asks for accounts.
- It needs one active **Super Admin**. It uses your Administrator, Engineer and Management accounts if they exist and falls back to the Super Admin.
- For Supply approvals to be posted, one account other than the first Super Admin must hold the **Supply** permission (an Administrator, or a second Super Admin). If none does, the requests are still created but stay pending, and the seed tells you so. Give that permission and run again with `--repair`.
- The database is the one in `MONGODB_URI` (`.env`). It must be a replica set (Supply uses transactions).

## Options
| Option | What it does |
|---|---|
| (none) | Seeds everything that is missing |
| `--dry-run` | Shows which accounts it would use and which sample records already exist. Writes nothing |
| `--only=store,supply` | Seeds only those sections (`clients, store, supply, reports, schedule`). Clients are always included |
| `--repair` | Re-checks every record, even in sections already marked complete |
| `--yes` | Needed when the database is not on this computer |

It refuses to run with `NODE_ENV=production`.

## Safe to run twice
- Every sample record has a fixed name (`SEED | ...` titles and report names, `SEED-...` stock codes, `seed-v1-...` supply request keys). A record is created only if its name is not found.
- A finished section is also marked in the `_seed_data` collection, so a second run skips it in one query.
- A lock in the same collection stops two runs at the same time (a lock older than 30 minutes is taken over).
- If a run stops half way, run it again. It carries on with what is missing.
- Tested: run 1, run 2 and `--repair` leave identical record counts; deleting records and markers then re-running restores exactly what was lost; two runs started together: one runs, one is refused.

## What you get
- **Clients** (6, one inactive), each with two machines.
- **Store** (about 20 items): healthy, low, zero and archived stock, consumables, a client-owned part, a borrowable spare with a second allocation, a machine-assigned part, one spare for every machine type, and pending/rejected stock requests. Created through the real item-creation service (serial numbers, reservations, movements, history).
- **Supply** through the real approval workflow: pending, rejected, withdrawn, expired, multi-line posted, own-allocation, cross-client borrowings (open, partly repaid, fully repaid), a machine borrowing, repayments (approved and pending), and two past accounting periods.
- **Reports** (13): pending, approved, rejected, withdrawn, corrected version, resubmission, archived, legal hold, tax record, deletion requested.
- **Schedule** (about 15 tasks plus audits, a correction and cancellation requests): upcoming, due today, overdue, awaiting approval, returned, completed on time and late, archived, replacement, cancelled (needs a second Super Admin).

## Not seeded, on purpose
Supply reversals, write-offs and receipts with attachments (they need real uploaded evidence), and photos/attachments on reports. The Supply workflow itself can create a few app notifications (for example low-stock alerts) for your existing accounts.

Sample records all contain `SEED` in their name, so they are easy to find and filter.
