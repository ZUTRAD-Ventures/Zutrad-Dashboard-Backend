Open GUIDE.md first (in VS Code). It explains everything, step by step.

Files in this update:
  package.json                  adds: npm run setup:db, and auto-start of MongoDB before npm run dev
  .gitignore                    ignores the local Mongo data and log
  .env.example.local            template for a teammate's own .env
  scripts/ensure-mongo.mjs      starts MongoDB + replica set automatically
  scripts/setup-local-db.mjs    one-time: creates demo database, asks for YOUR 4 emails + ONE shared password
  scripts/seed-zutrad-demo.mjs  your seed script, patched to accept custom emails (defaults unchanged if none given)
  scripts/reset-fresh-db.mjs    optional helper: inspect / drop the local test database
