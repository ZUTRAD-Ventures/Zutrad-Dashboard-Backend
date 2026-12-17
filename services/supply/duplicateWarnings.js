// NFSR-SUP-018: the duplicate-supply warning used to run one Supply.find per import entry.
// This module collects (client, date, signature) probes while validating, then answers all of
// them with ONE query per chunk. Rule is unchanged: warn when a POSTED supply for the same
// client and supply date has the same line signature.
import Supply from "../../models/Supply.js";

const CHUNK = 200;
const defaultStore = {
  find: (pairs) => Supply.find({ status: "posted", $or: pairs.map((p) => ({ client: p.client, supplyDateKey: p.dateKey })) }).select("client supplyDateKey lines").lean(),
};

export function createDuplicateProbe(signature, store = defaultStore) {
  const probes = [];
  const stats = { queries: 0 };
  return {
    stats,
    add(entry, client, dateKey, lines) { probes.push({ entry, client: String(client), dateKey, sig: signature(lines) }); },
    async resolve() {
      const byPair = new Map();
      for (let i = 0; i < probes.length; i += CHUNK) {
        const slice = probes.slice(i, i + CHUNK);
        const pairs = [...new Map(slice.map((p) => [`${p.client}|${p.dateKey}`, { client: p.client, dateKey: p.dateKey }])).values()];
        stats.queries++;
        for (const s of await store.find(pairs)) {
          const k = `${String(s.client)}|${s.supplyDateKey}`;
          if (!byPair.has(k)) byPair.set(k, []);
          byPair.get(k).push(signature(s.lines));
        }
      }
      for (const p of probes) p.entry.warning = (byPair.get(`${p.client}|${p.dateKey}`) ?? []).includes(p.sig);
      probes.length = 0;
    },
  };
}
