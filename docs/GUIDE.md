# Zutrad Backend: run it locally from VS Code (no extra launchers)

After this one-time setup, you only ever run **`npm run dev`**.
`03-Start-Backend.cmd` and the other setup `.cmd` files are no longer needed.

## What you need installed first
- **Node.js 22 or newer** (check with `node --version`)
- **MongoDB Community Server** (the normal Windows installer; it provides `mongod.exe`)
- **VS Code**

## One-time setup

### 1. Copy the update files into the backend folder
Open the `Zutrad-Dashboard-Backend` folder in VS Code and copy in, overwriting if asked:

| From the update folder | Into the backend folder |
|---|---|
| `package.json` | `package.json` |
| `.gitignore` | `.gitignore` |
| `scripts/ensure-mongo.mjs` | `scripts/ensure-mongo.mjs` |
| `scripts/setup-local-db.mjs` | `scripts/setup-local-db.mjs` |
| `scripts/reset-fresh-db.mjs` | `scripts/reset-fresh-db.mjs` |
| `scripts/seed-zutrad-demo.mjs` | `scripts/seed-zutrad-demo.mjs` (replaces the old one; it now accepts your own emails) |

### 2. Create your `.env` file
If the backend folder has no `.env`, copy `.env.example.local` to a new file named `.env`.
Then replace `JWT_SECRET` with your own random secret. Generate one with:

```powershell
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
```

Paste the output after `JWT_SECRET=`. **Never share or commit your `.env`.**

### 3. Install packages
Open the VS Code terminal in the backend folder:

```powershell
npm install
```

### 4. Create the local database with YOUR emails and password
```powershell
npm run setup:db
```

This starts MongoDB for you, creates the demo database, and asks you for:

1. **Four login emails**, one each for Super Admin, Administrator, Engineer and Management. Use any
   emails you like, but each must be different. Gmail tip: `yourname+admin@gmail.com`,
   `yourname+engineer@gmail.com` and so on all arrive in your own inbox.
2. **One shared password** for all four accounts (8+ characters; typing is hidden and you type it twice).

When it finishes it prints the four emails. Nothing from anyone else's setup is used: the
emails and password exist only in your own local database.

## Every day after that

```powershell
npm run dev
```

MongoDB starts automatically in the background and keeps your data. Log in with one of the
emails you chose and your password.

## Troubleshooting

**"mongod not found"**: Find `mongod.exe` (usually `C:\Program Files\MongoDB\Server\<version>\bin\mongod.exe`) and run:
```powershell
[Environment]::SetEnvironmentVariable("MONGOD_PATH", "C:\Program Files\MongoDB\Server\<version>\bin\mongod.exe", "User")
```
Close and reopen VS Code, then try again.

**"This database already holds N real records"**: `setup:db` refuses to overwrite a database that has real data in it. Nothing was changed. If you are sure you only want the demo data, ask the person who gave you this guide.

**You forgot your password**: run `npm run setup:db` again. It asks you to type `YES`, erases the *demo* database, and creates a fresh one where you pick the emails and password again.

**"Port 5000 is occupied"**: an old backend is still running. Close its terminal, or in PowerShell run `Get-NetTCPConnection -LocalPort 5000 | Select OwningProcess` and stop that process.

**Mongo seems stuck or will not start**: look at `mongod-zutrad.log` in the backend folder.

**Where is the data?** In a `.mongo-data` folder inside the backend. It is in `.gitignore`, so it is never committed. Deleting it gives you a clean start (then run `npm run setup:db` again).
