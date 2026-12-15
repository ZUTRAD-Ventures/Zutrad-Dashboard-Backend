// scripts/reset-fresh-db.mjs
// Shows what is inside the local test database, and with --yes drops it so the demo seed can run.
// Only ever touches "zutrad_seed_test" on the local zutradTest replica set (port 27018).
import mongoose from "mongoose";

const URI = "mongodb://127.0.0.1:27018/zutrad_seed_test?replicaSet=zutradTest&directConnection=true";
const DB = "zutrad_seed_test";
const yes = process.argv.includes("--yes");

const client = new mongoose.mongo.MongoClient(URI, { serverSelectionTimeoutMS: 6000 });
try {
  await client.connect();
  const db = client.db(DB);
  const hello = await db.admin().command({ hello: 1 });
  if (hello.setName !== "zutradTest") throw Error("Not the zutradTest replica set. Nothing changed.");

  const cols = await db.listCollections({}, { nameOnly: true }).toArray();
  let total = 0;
  console.log(`Database ${DB}: ${cols.length} collections`);
  for (const c of cols) {
    const n = await db.collection(c.name).countDocuments();
    total += n;
    console.log(`  ${c.name}: ${n} documents`);
  }
  console.log(`Total documents: ${total}`);

  if (!yes) {
    console.log("\nNothing changed. If this looks empty/unwanted, run again with --yes to drop it.");
  } else {
    await db.dropDatabase();
    console.log(`\nDropped ${DB}. You can run the seed now.`);
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await client.close();
}
