import Schedule from "../models/Schedule.js";
import User from "../models/User.js";

// NFSR-SCH-003: fills in the people on a LIST of plain (lean) tasks with two
// queries in total, instead of one populate query per field per request. The
// result has the same shape Mongoose populate gives, so toClient() is unchanged.
const idStr = (v) => (v ? String(v._id ?? v) : "");

export const hydratePeople = async (rows) => {
  const userIds = new Set();
  const replaceIds = new Set();
  const add = (v) => { const s = idStr(v); if (s) userIds.add(s); };
  for (const r of rows) {
    add(r.assignedTo); add(r.createdBy); add(r.completedBy); add(r.cancelledBy); add(r.cancellationRequestedBy);
    add(r.submission?.by);
    (r.deadlineHistory ?? []).forEach((d) => add(d.setBy));
    (r.submissionLog ?? []).forEach((l) => { add(l.submittedBy); add(l.rejectedBy); });
    if (r.replacesSchedule) replaceIds.add(idStr(r.replacesSchedule));
  }
  const [users, replaced] = await Promise.all([
    userIds.size ? User.find({ _id: { $in: [...userIds] } }).select("firstName surname isActive").lean() : [],
    replaceIds.size ? Schedule.find({ _id: { $in: [...replaceIds] } }).select("title status").lean() : [],
  ]);
  const U = new Map(users.map((u) => [String(u._id), u]));
  const R = new Map(replaced.map((t) => [String(t._id), t]));
  const person = (v) => (v ? U.get(idStr(v)) ?? null : v ?? null);
  return rows.map((r) => ({
    ...r,
    assignedTo: person(r.assignedTo), createdBy: person(r.createdBy), completedBy: person(r.completedBy),
    cancelledBy: person(r.cancelledBy), cancellationRequestedBy: person(r.cancellationRequestedBy),
    submission: r.submission ? { ...r.submission, by: person(r.submission.by) } : r.submission,
    submissionLog: (r.submissionLog ?? []).map((l) => ({ ...l, submittedBy: person(l.submittedBy), rejectedBy: person(l.rejectedBy) })),
    deadlineHistory: (r.deadlineHistory ?? []).map((d) => ({ ...d, setBy: person(d.setBy) })),
    replacesSchedule: r.replacesSchedule ? R.get(idStr(r.replacesSchedule)) ?? null : null,
  }));
};
