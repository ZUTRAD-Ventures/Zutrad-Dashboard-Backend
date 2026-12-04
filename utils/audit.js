import ScheduleAudit from "../models/ScheduleAudit.js";

// NFSR-SCH-009: appends audit rows. Always call it inside the same atomic save as
// the change it records. The actor and the time are decided HERE, on the server;
// callers pass the actor from the verified login, never from a request body.
//   entries: [{ schedule, event, actor: { id, name } | null, reason?, details?, at? }]
export const recordAudit = async (entries, { session = null, undo = null, step = async () => {} } = {}) => {
  const list = (Array.isArray(entries) ? entries : [entries]).filter(Boolean);
  if (!list.length) return [];
  await step("audit");
  const now = new Date();
  const docs = list.map((e) => ({
    schedule: e.schedule, event: e.event,
    actor: e.actor ? { id: e.actor.id ?? null, name: e.actor.name ?? "" } : null,
    at: e.at ?? now, reason: e.reason ?? "", details: e.details ?? {},
  }));
  const rows = await ScheduleAudit.insertMany(docs, session ? { session, ordered: true } : { ordered: true });
  // The undo is only for the standalone (no-transaction) fallback, undoing a row
  // written by the SAME failed request. It goes around the immutability guard on
  // purpose; no request can reach it.
  if (undo) undo.push(() => ScheduleAudit.collection.deleteMany({ _id: { $in: rows.map((r) => r._id) } }));
  return rows;
};
