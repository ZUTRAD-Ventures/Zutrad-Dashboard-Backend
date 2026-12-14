// In-app notifications for the Supply approval workflow. A request nobody sees stalls, so
// every Super Admin other than the requester is told when one is waiting, and the requester is
// told how it was decided. Stored in the same Notification collection as Schedule and Report
// events, keyed by (recipient, event, dedupeKey): a retry or a double click never notifies twice.
// Best effort and AFTER the request committed: a failure here is logged and never undoes it.
import Notification from "../../models/Notification.js";
import User from "../../models/User.js";
import { ELIGIBLE } from "../../utils/notify.js";

const KIND_LABEL = { write_off:"a debt write-off", bulk_reversal:"a bulk reversal",
  supply: "a supply", supply_reversal: "a supply reversal", repayment: "a repayment", settlement_reversal: "a repayment reversal",
};

const write = async (recipients, { event, dedupeKey, title, message }) => {
  const ids = [...new Set(recipients.map(String))];
  if (!ids.length) return;
  await Notification.bulkWrite(
    ids.map((recipient) => ({
      updateOne: {
        filter: { recipient, event, dedupeKey: String(dedupeKey) },
        update: { $setOnInsert: { type: "supply", title, message, link: "/supply", public: true, readAt: null } },
        upsert: true,
      },
    })),
    { ordered: false }
  );
};

export const notifyApprovers = async (approval) => {
  try {
    const supers = await User.find({ role: "superadmin", ...ELIGIBLE, _id: { $ne: approval.requestedBy } }).select("_id").lean();
    await write(supers.map((u) => u._id), {
      event: "supply_request_pending", dedupeKey: approval._id,
      title: "Supply request waiting for approval",
      message: `${approval.refNo ?? "A request"} for ${KIND_LABEL[approval.kind] ?? "a supply action"} needs a different Super Admin to approve or reject it.`,
    });
  } catch (err) { console.error("[supply notify approvers]", err.message); }
};

export const notifyRequester = async (approval) => {
  try {
    if (!["approved", "rejected"].includes(approval.status)) return; // a withdrawal is the requester's own act
    await write([approval.requestedBy], {
      event: `supply_request_${approval.status}`, dedupeKey: approval._id,
      title: approval.status === "approved" ? "Supply request approved" : "Supply request rejected",
      message: `${approval.refNo ?? "Your request"} for ${KIND_LABEL[approval.kind] ?? "a supply action"} was ${approval.status}${approval.kind === "bulk_reversal" && approval.status === "approved" ? " and queued for independent processing" : ""}${approval.status === "rejected" && approval.decisionNote ? `: ${approval.decisionNote}` : "."}`,
    });
  } catch (err) { console.error("[supply notify requester]", err.message); }
};
