import Schedule from "../models/Schedule.js";
import { notify, adminIds, nameOf } from "./notify.js";

// FSR-SCH-028. Call AFTER a person has been saved as deactivated. Their Pending
// tasks are left exactly as they are (nothing is completed, cancelled or
// deleted); Admins are told so they can reassign or cancel them.
// `deactivatedAt` makes the notification unique per deactivation.
export const notifyAdminsOfDeactivation = async (user, deactivatedAt = new Date()) => {
  const tasks = await Schedule.find({ assignedTo: user._id, status: "pending" }).select("title").sort({ dueDate: 1, _id: 1 }).lean();
  if (!tasks.length) return 0;
  const shown = tasks.slice(0, 3).map((t) => `"${t.title}"`).join(", ");
  const more = tasks.length > 3 ? ` and ${tasks.length - 3} more` : "";
  await notify(await adminIds(), {
    event: "assignee_deactivated", dedupeKey: `${user._id}:${new Date(deactivatedAt).getTime()}`,
    title: "Assignee deactivated",
    message: `${nameOf(user)} was deactivated and still has ${tasks.length} Pending task${tasks.length === 1 ? "" : "s"}: ${shown}${more}. Reassign or cancel ${tasks.length === 1 ? "it" : "them"}.`,
    link: "/schedule",
  });
  return tasks.length;
};
