const pick = (v, id) => (typeof v === "function" ? v(id) : v);

// Turns one event into one fully written message per recipient. title / message /
// public may be functions of the recipient id, for events where people need
// different wording or the previous assignee must not see task details
// (FSR-SCH-029).
export const buildItems = (recipients, payload) => {
  const unique = [...new Set((recipients ?? []).filter(Boolean).map(String))];
  const { event, dedupeKey, scheduleId = null, link, type: requestedType } = payload;
  const type = requestedType ?? "schedule";
  return unique.map((recipient) => ({
    recipient, event, dedupeKey: String(dedupeKey), schedule: scheduleId,
    title: pick(payload.title, recipient), message: pick(payload.message, recipient), type,
    link: link ?? (scheduleId ? `/schedule?task=${scheduleId}` : "/schedule"),
    public: !!pick(payload.public, recipient),
  }));
};

// Each write is an upsert keyed on (recipient, event, dedupeKey), so retrying, a
// double submit, or two scheduler instances never notify anyone twice.
export const opsFor = (items) =>
  items.map((it) => ({
    updateOne: {
      filter: { recipient: it.recipient, event: it.event, dedupeKey: String(it.dedupeKey) },
      update: {
        $setOnInsert: {
          type: it.type ?? "schedule", schedule: it.schedule ?? null, title: it.title, message: it.message,
          link: it.link || (it.schedule ? `/schedule?task=${it.schedule}` : "/schedule"),
          public: !!it.public, readAt: null,
        },
      },
      upsert: true,
    },
  }));

