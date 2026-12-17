// NFSR-STO-002: database-level constraints for the stock collections.
//
// Identifier uniqueness already lives in unique indexes (StoreItem.serialNumber,
// SerialReservation _id and (prefix, seq), StockAllocation (item, ownerKey), PartAssignment
// (allocation, machineId), StoreItem.stockCodeKey). This module adds server-side $jsonSchema
// validators so a direct write that bypasses Mongoose still fails when it would store a
// negative / fractional / non-numeric balance.
//
// validationLevel "moderate": documents that are ALREADY invalid are not blocked from
// unrelated updates (legacy data stays editable; reconciliation reports it), but every
// insert and every update of a valid document is checked. validationAction "error".
// Reference validity (client / item / allocation exist and are active) cannot be expressed
// in a collection validator; it is enforced in the transaction by the services
// (resolveOwnerId, assignInTx) and audited by services/reconciliation.js.
const whole = { bsonType: ["int", "long", "double", "decimal"], minimum: 0, multipleOf: 1 };
const signedWhole = { bsonType: ["int", "long", "double", "decimal"], multipleOf: 1 };

// collection name -> $jsonSchema   (names are the Mongoose defaults for the models)
export const buildValidators = () => ({
  stockallocations: { bsonType: "object", properties: { quantity: whole, assignedQuantity: whole, ownerType: { enum: ["general", "client"] } } },
  partassignments: { bsonType: "object", properties: { quantity: whole } },
  stockmovements: { bsonType: "object", properties: { quantityChange: signedWhole, balanceBefore: whole, balanceAfter: whole } },
  storeitems: { bsonType: "object", properties: { serialNumber: { bsonType: "string", minLength: 1 } } },
  serialreservations: { bsonType: "object", required: ["prefix", "seq"], properties: { _id: { bsonType: "string" }, prefix: { bsonType: "string" }, seq: { bsonType: ["int", "long", "double"], minimum: 1, multipleOf: 1 } } },
});

// Idempotent: collMod with the same schema is a no-op in effect. Returns the list applied.
export const applyDbConstraints = async (db, { collections = buildValidators() } = {}) => {
  const applied = [];
  for (const [name, $jsonSchema] of Object.entries(collections)) {
    const exists = (await db.listCollections({ name }, { nameOnly: true }).toArray()).length > 0;
    if (!exists) await db.createCollection(name);
    await db.command({ collMod: name, validator: { $jsonSchema }, validationLevel: "moderate", validationAction: "error" });
    applied.push(name);
  }
  return applied;
};
