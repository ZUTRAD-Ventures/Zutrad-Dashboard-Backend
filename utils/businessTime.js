// Business-timezone date helpers (FSR-SCH-004).
// Every "today" and every deadline in the Schedule feature is judged in this one
// timezone, never in the server's or the browser's local zone.
// A live binding: the Super Admin can change it (FSR-SCH-031), and every module
// that imports it sees the new value.
export let BUSINESS_TIMEZONE = process.env.BUSINESS_TIMEZONE || "Africa/Lagos";
export const setBusinessTimezone = (tz) => { BUSINESS_TIMEZONE = tz; };
export const isValidTimezone = (tz) => {
  if (typeof tz !== "string" || !tz.trim()) return false;
  try { new Intl.DateTimeFormat("en-CA", { timeZone: tz }); return true; } catch { return false; }
};

const partsIn = (date, timeZone) => {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const o = {};
  for (const p of fmt.formatToParts(date)) o[p.type] = p.value;
  return {
    y: Number(o.year), m: Number(o.month), d: Number(o.day),
    h: Number(o.hour), mi: Number(o.minute), s: Number(o.second),
  };
};

// "YYYY-MM-DD" for the current business day.
export const businessTodayKey = (now = new Date()) => {
  const { y, m, d } = partsIn(now, BUSINESS_TIMEZONE);
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
};

// Accepts "YYYY-MM-DD" (or an ISO string that starts with one) and returns the
// date key only if it is a real calendar day. Otherwise null.
export const parseDateKey = (value) => {
  if (typeof value !== "string") return null;
  const m = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
};

// Offset (ms) of the business timezone from UTC at a given instant.
const offsetMs = (instant) => {
  const p = partsIn(instant, BUSINESS_TIMEZONE);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(instant.getTime() / 1000) * 1000;
};

// The instant at which the due calendar day ENDS in the business timezone
// (23:59:59.999 local). This is the task's deadline.
export const endOfBusinessDay = (dateKey) => {
  const [y, m, d] = dateKey.split("-").map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999));
  let t = guess.getTime() - offsetMs(guess);
  t = guess.getTime() - offsetMs(new Date(t)); // second pass handles DST edges
  return new Date(t);
};

// 0 (Sunday) to 6 (Saturday) for a "YYYY-MM-DD" calendar day.
export const weekdayOfKey = (key) => new Date(`${key}T12:00:00.000Z`).getUTCDay();

// What the business clock reads right now: the day, the minutes since local
// midnight and the weekday, all in the business timezone.
export const businessClock = (now = new Date()) => {
  const p = partsIn(now, BUSINESS_TIMEZONE);
  const dateKey = `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
  return { dateKey, minutes: p.h * 60 + p.mi, weekday: weekdayOfKey(dateKey) };
};

// "YYYY-MM-DD" of the business-timezone calendar day that contains an instant.
export const businessDateKeyOf = (instant) => businessTodayKey(new Date(instant));

// Whole calendar days from key A to key B (B - A). Both are "YYYY-MM-DD".
export const calendarDaysBetween = (a, b) => {
  const [ya, ma, da] = a.split("-").map(Number);
  const [yb, mb, db] = b.split("-").map(Number);
  return Math.round((Date.UTC(yb, mb - 1, db) - Date.UTC(ya, ma - 1, da)) / 86400000);
};
