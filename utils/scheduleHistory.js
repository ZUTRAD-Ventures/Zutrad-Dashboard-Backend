// FSR-SCH-016: builds one task's history from the records the app already keeps
// (the task, its corrections, its cancellation requests and its replacements).
// Nothing here is stored separately, and none of those records is ever deleted
// or rewritten, so the history can't drift from what actually happened.
import { effectiveDeadlineHistory, timelinessOf } from "./scheduleRules.js";

const keyOf = (d) => new Date(d).toISOString().slice(0, 10);
const idOf = (v) => (v && typeof v === "object" ? String(v._id ?? v.id ?? "") : v ? String(v) : "");
const FIELD_LABELS = { title: "Title", description: "Description", dueDate: "Due date", assignedTo: "Assignee" };

// A populated user ({ _id, firstName, surname }) or a bare id -> { id, name }.
const person = (v, names) => {
  const id = idOf(v);
  if (!id) return null;
  if (v && typeof v === "object" && (v.firstName || v.surname)) return { id, name: `${v.firstName ?? ""} ${v.surname ?? ""}`.trim() };
  return { id, name: names?.[id] ?? "Unknown user" };
};

// Turn a correction's before/after into readable { field, label, from, to } rows.
const changesOf = (corr, names) =>
  Object.keys(corr.after ?? {}).map((field) => {
    const show = (v) => (field === "assignedTo" ? person(v, names)?.name ?? "—" : v === "" || v == null ? "(blank)" : String(v));
    return { field, label: FIELD_LABELS[field] ?? field, from: show(corr.before?.[field]), to: show(corr.after[field]) };
  });

// Value a field had when the task was created: what the earliest approved
// correction replaced, or today's value if it never changed.
const initialValue = (task, approved, field, current) => {
  const first = approved.find((c) => c.after && field in c.after);
  return first ? first.before?.[field] : current;
};

export const buildHistory = ({ task, corrections = [], cancellations = [], replacements = [], names = {} }) => {
  const events = [];
  const add = (e) => events.push({ ...e, seq: events.length });

  const approved = corrections
    .filter((c) => c.status === "approved" && c.reviewedAt)
    .sort((a, b) => new Date(a.reviewedAt) - new Date(b.reviewedAt));
  const history = effectiveDeadlineHistory(task);

  // 1. creation
  const initialDue = history[0] ? keyOf(history[0].dueDate) : keyOf(task.dueDate);
  const initialAssignee = initialValue(task, approved, "assignedTo", idOf(task.assignedTo));
  add({
    type: "created", at: task.createdAt, actor: person(task.createdBy, names), reason: "",
    details: {
      title: initialValue(task, approved, "title", task.title),
      description: initialValue(task, approved, "description", task.description ?? ""),
      assignee: person(initialAssignee, names),
      dueDate: initialDue,
      deadlineAt: history[0]?.deadlineAt ?? task.deadlineAt,
      replaces: task.replacesSchedule ? { id: idOf(task.replacesSchedule), title: task.replacesSchedule?.title ?? "" } : null,
    },
  });

  // 2. corrections: proposed, then how each ended
  for (const c of corrections) {
    const changes = changesOf(c, names);
    add({ type: "correction_proposed", at: c.createdAt, actor: person(c.proposedBy, names), reason: c.reason, details: { kinds: c.kinds, changes, correctionId: idOf(c) } });
    if (c.status === "approved") {
      add({ type: "correction_applied", at: c.reviewedAt, actor: person(c.reviewedBy, names), reason: c.reason, details: { kinds: c.kinds, changes, proposedBy: person(c.proposedBy, names), correctionId: idOf(c) } });
    } else if (c.status === "rejected") {
      add({ type: "correction_rejected", at: c.reviewedAt ?? c.updatedAt, actor: person(c.reviewedBy, names), reason: c.reviewNote || "", details: { changes, correctionId: idOf(c) } });
    } else if (c.status === "stale") {
      add({ type: "correction_stale", at: c.updatedAt, actor: null, reason: c.staleReason || "", details: { changes, correctionId: idOf(c) } });
    }
  }

  // 3. completion submissions (sent back, cleared by reassignment, or still on the task)
  const submitted = (s) => ({
    type: "completion_submitted", at: s.submittedAt ?? s.at, actor: person(s.submittedBy ?? s.by, names), reason: "",
    details: { note: s.note || "", deadlineAt: s.deadlineAt ?? null, submissionId: idOf(s.submissionId ?? s.sid) },
  });
  for (const l of task.submissionLog ?? []) {
    add(submitted(l));
    if (l.rejectedBy) {
      add({ type: "completion_returned", at: l.rejectedAt, actor: person(l.rejectedBy, names), reason: l.reason || "", details: { submittedBy: person(l.submittedBy, names), submittedAt: l.submittedAt } });
    } else {
      add({ type: "submission_cleared", at: l.rejectedAt, actor: null, reason: l.reason || "", details: { submittedBy: person(l.submittedBy, names), submittedAt: l.submittedAt } });
    }
  }
  if (task.submission?.at) add(submitted(task.submission));

  // 4. approval
  if (task.status === "completed" && task.completedAt) {
    const t = timelinessOf(task);
    add({
      type: "completion_approved", at: task.completedAt, actor: person(task.completedBy, names), reason: task.completionNote || "",
      details: t ? { submittedAt: t.submittedAt, approvedAt: t.approvedAt, deadlineAt: t.deadlineAt, onTime: t.onTime, daysLate: t.daysLate } : {},
    });
  }

  // 5. cancellation requests and how each ended
  for (const c of cancellations) {
    add({ type: "cancellation_requested", at: c.createdAt, actor: person(c.requestedBy, names), reason: c.reason, details: { cancellationId: idOf(c) } });
    if (c.status === "approved") {
      add({ type: "cancellation_approved", at: c.reviewedAt ?? task.cancelledAt, actor: person(c.reviewedBy, names), reason: c.reason, details: { requestedBy: person(c.requestedBy, names), note: c.reviewNote || "", cancellationId: idOf(c) } });
    } else if (c.status === "rejected") {
      add({ type: "cancellation_rejected", at: c.reviewedAt ?? c.updatedAt, actor: person(c.reviewedBy, names), reason: c.reviewNote || "", details: { requestedBy: person(c.requestedBy, names), cancellationId: idOf(c) } });
    } else if (c.status === "stale") {
      add({ type: "cancellation_stale", at: c.updatedAt, actor: null, reason: c.staleReason || "", details: { cancellationId: idOf(c) } });
    }
  }

  // 6. replacement tasks created from this one
  for (const r of replacements) {
    add({ type: "replacement_created", at: r.createdAt, actor: person(r.createdBy, names), reason: "", details: { replacementId: idOf(r), title: r.title, assignee: person(r.assignedTo, names) } });
  }

  events.sort((a, b) => new Date(a.at) - new Date(b.at) || a.seq - b.seq);
  return events.map(({ seq, ...e }) => e);
};
