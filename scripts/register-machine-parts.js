// Operator-only initial inventory registration. Does not transfer or infer warehouse stock.
// Run during a maintenance window with verified, non-overlapping installed counts.
import dotenv from "dotenv";
import mongoose from "mongoose";
import { readFile } from "node:fs/promises";
import Client from "../models/Client.js";
import StoreItem from "../models/StoreItem.js";
import User from "../models/User.js";
import MachineAssignment from "../models/MachineAssignment.js";
import { isObjectIdString } from "../utils/normalize.js";
dotenv.config();
const file = process.argv[2];
const apply = process.argv.includes("--apply");
const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
if (!file || !uri) throw new Error("Usage: node scripts/register-machine-parts.js verified.json [--apply]; configure MONGO_URI explicitly.");
const rows = JSON.parse(await readFile(file, "utf8"));
if (!Array.isArray(rows) || !rows.length) throw new Error("Provide a non-empty JSON array of verified assignments.");
await mongoose.connect(uri, { autoCreate: false, autoIndex: false });
try {
  const seen = new Set(), contacts = new Map();
  for (const [index, row] of rows.entries()) {
    const { client, machineId, storeItem, ownerUser, quantity } = row;
    if (![client, machineId, storeItem, ownerUser].every(isObjectIdString) || !Number.isSafeInteger(quantity) || quantity < 0) throw new Error(`Invalid IDs or quantity on row ${index+1}`);
    const key = [client, machineId, storeItem].join(":");
    const machineKey = `${client}:${machineId}`;
    if (seen.has(key) || (contacts.has(machineKey) && contacts.get(machineKey) !== ownerUser)) throw new Error(`Duplicate assignment or conflicting owner contact on row ${index+1}`);
    seen.add(key); contacts.set(machineKey, ownerUser);
    const c = await Client.findById(client);
    const part = await StoreItem.findById(storeItem);
    const owner = await User.exists({ _id: ownerUser, isApproved: true, isActive: { $ne: false } });
    if (!c?.machines.id(machineId) || !part || part.itemType === "consumable" || !owner) throw new Error(`Unknown machine, part or approved contact on row ${index+1}`);
    const existing = await MachineAssignment.findOne({client, machineId, storeItem});
    if (existing) throw new Error(`Assignment already registered on row ${index+1}; this tool does not overwrite balances.`);
    if (await MachineAssignment.exists({client, machineId, ownerUser: { $ne: ownerUser }})) throw new Error(`Owner contact conflicts with an existing assignment on row ${index+1}`);
  }
  if (apply) {
    await MachineAssignment.createCollection();
    await MachineAssignment.createIndexes();
    await mongoose.connection.transaction(async session => {
      await MachineAssignment.insertMany(rows.map(({client,machineId,storeItem,ownerUser,quantity}) => ({client,machineId,storeItem,ownerUser,quantity})), {session});
    });
  }
  console.log(`${rows.length} verified assignments ${apply ? "registered" : "validated only (dry run)"}. No Store balances changed.`);
} finally { await mongoose.disconnect(); }
