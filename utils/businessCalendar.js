import BusinessCalendar from "../models/BusinessCalendar.js";
import { parseDateKey, weekdayOfKey, isValidTimezone, setBusinessTimezone } from "./businessTime.js";

// ── Shared business calendar (FSR-SCH-031) ────────────────────────────────────
// One in-memory copy, refreshed whenever a Super Admin saves. Every Schedule
// rule (non-working-day warnings, end-of-day alerts, the timezone) reads it
// from here, so they can never disagree.
export const CALENDAR_DEFAULTS = {
  timezone: "Africa/Lagos",
  workingDays: [1, 2, 3, 4, 5], // Monday to Friday
  workdayStart: "09:00",
  workdayEnd: "17:00",
  reminderLeadMinutes: 30,
  holidays: [], // Nigerian public holidays are entered by a Super Admin
};

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
let cache = { ...CALENDAR_DEFAULTS };

export const toMinutes = (hhmm) => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm ?? ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

const shape = (doc) => ({
  timezone: doc.timezone || CALENDAR_DEFAULTS.timezone,
  workingDays: [...(doc.workingDays ?? CALENDAR_DEFAULTS.workingDays)].sort((a, b) => a - b),
  workdayStart: doc.workdayStart || CALENDAR_DEFAULTS.workdayStart,
  workdayEnd: doc.workdayEnd || CALENDAR_DEFAULTS.workdayEnd,
  reminderLeadMinutes: doc.reminderLeadMinutes ?? CALENDAR_DEFAULTS.reminderLeadMinutes,
  holidays: (doc.holidays ?? []).map((h) => ({ date: h.date, name: h.name })).sort((a, b) => a.date.localeCompare(b.date)),
});

export const getCalendar = () => cache;

export const loadCalendar = async () => {
  const doc = await BusinessCalendar.findOne({ key: "default" }).lean();
  cache = doc ? shape(doc) : { ...CALENDAR_DEFAULTS };
  setBusinessTimezone(cache.timezone);
  return cache;
};

// Checks a Super Admin's input. Returns { value } or { errors: { field: message } }.
export const validateCalendarInput = (body = {}) => {
  const errors = {};
  const out = {};

  if (!isValidTimezone(body.timezone)) errors.timezone = "Enter a valid timezone name, for example Africa/Lagos.";
  else out.timezone = body.timezone.trim();

  if (!Array.isArray(body.workingDays) || !body.workingDays.length || !body.workingDays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
    errors.workingDays = "Choose at least one working day.";
  } else out.workingDays = [...new Set(body.workingDays)].sort((a, b) => a - b);

  const start = toMinutes(body.workdayStart);
  const end = toMinutes(body.workdayEnd);
  if (start === null) errors.workdayStart = "Use a 24-hour time such as 09:00.";
  if (end === null) errors.workdayEnd = "Use a 24-hour time such as 17:00.";
  if (start !== null && end !== null && end <= start) errors.workdayEnd = "The working day must end after it starts.";
  out.workdayStart = body.workdayStart; out.workdayEnd = body.workdayEnd;

  const lead = Number(body.reminderLeadMinutes ?? CALENDAR_DEFAULTS.reminderLeadMinutes);
  if (!Number.isInteger(lead) || lead < 5 || lead > 240) errors.reminderLeadMinutes = "Reminder lead time must be 5 to 240 minutes.";
  else if (start !== null && end !== null && end - lead <= start) errors.reminderLeadMinutes = "The reminder would fall before the working day starts.";
  out.reminderLeadMinutes = lead;

  if (!Array.isArray(body.holidays ?? [])) errors.holidays = "Holidays must be a list.";
  else {
    const list = body.holidays ?? [];
    const seen = new Set();
    const clean = [];
    for (const h of list) {
      const key = parseDateKey(h?.date);
      const name = typeof h?.name === "string" ? h.name.trim() : "";
      if (!key) { errors.holidays = "Every holiday needs a valid date (YYYY-MM-DD)."; break; }
      if (!name || name.length > 80) { errors.holidays = "Every holiday needs a name of up to 80 characters."; break; }
      if (seen.has(key)) { errors.holidays = `${key} is listed twice.`; break; }
      seen.add(key);
      clean.push({ date: key, name });
    }
    if (list.length > 400) errors.holidays = "No more than 400 holidays.";
    out.holidays = clean;
  }

  return Object.keys(errors).length ? { errors } : { value: out };
};

export const saveCalendar = async (value, userId) => {
  await BusinessCalendar.findOneAndUpdate(
    { key: "default" }, { $set: { ...value, updatedBy: userId } }, { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return loadCalendar();
};

// Is this calendar day a working day? { working: true } or { working: false, reason }.
// A holiday wins over a normal working weekday.
export const dayStatus = (dateKey, cal = cache) => {
  const holiday = cal.holidays.find((h) => h.date === dateKey);
  if (holiday) return { working: false, reason: `a public holiday (${holiday.name})` };
  const wd = weekdayOfKey(dateKey);
  if (!cal.workingDays.includes(wd)) return { working: false, reason: `a non-working day (${DAY_NAMES[wd]})` };
  return { working: true };
};
