// KNOWN_ISSUES #36: names the slow stage of an evidence upload (content check, malware scan, promote, DB commit ...).
// Silent unless SUPPLY_STAGE_LOG=1 or the request needs longer than SUPPLY_SLOW_STAGE_MS (default 5000 ms) AFTER the
// bytes have arrived. No behaviour change: it only measures and logs one line per request.
export const slowThresholdMs = () => Number(process.env.SUPPLY_SLOW_STAGE_MS) || 5000;

export const stageTimer = (label, { now = Date.now, log = (line) => console.warn(line), env = process.env } = {}) => {
  const start = now();
  let last = start;
  const marks = [];
  let finished = false;
  return {
    mark(name) { const t = now(); marks.push([name, t - last]); last = t; },
    done() {
      if (finished) return null;
      finished = true;
      const total = now() - start;
      const rest = total - marks.reduce((sum, [, ms]) => sum + ms, 0);
      const parts = [...marks, ["respond", rest]].map(([n, ms]) => `${n}=${ms}ms`).join(" ");
      const line = `[supply-stages] ${label} total=${total}ms ${parts}`;
      if (env.SUPPLY_STAGE_LOG === "1" || total > slowThresholdMs()) { log(line); return line; }
      return null;
    },
  };
};
