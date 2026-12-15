Copy into Zutrad-Dashboard-Backend (overwrite package.json):

  update\package.json                -> Zutrad-Dashboard-Backend\package.json
  update\scripts\ensure-mongo.mjs    -> Zutrad-Dashboard-Backend\scripts\ensure-mongo.mjs
  update\scripts\reset-fresh-db.mjs  -> Zutrad-Dashboard-Backend\scripts\reset-fresh-db.mjs

Normal use (after setup):  npm run dev     (MongoDB starts automatically)

ONE-TIME demo data load (stop the backend first, Ctrl+C):

  node scripts/reset-fresh-db.mjs            (shows what is in the DB, changes nothing)
  node scripts/reset-fresh-db.mjs --yes      (only if it is empty: drops it)
  $env:ZUTRAD_SEED_PASSWORD = 'your-password'
  node scripts/seed-zutrad-demo.mjs
  npm run dev
