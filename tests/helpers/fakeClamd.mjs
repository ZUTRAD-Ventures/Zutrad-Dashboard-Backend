// Test-only stand-in for clamd (INSTREAM protocol). Production stays fail-closed when CLAMAV_HOST is unset
// (KNOWN_ISSUES #7 / GAPS G4); DB suites that upload evidence start this and pass CLAMAV_HOST/CLAMAV_PORT to the server.
import net from "node:net";
export const startFakeClamd = (decide = (p) => (p.includes("EICAR") ? "stream: Eicar-Signature FOUND" : "stream: OK")) => new Promise((resolve) => {
  const srv = net.createServer((sock) => {
    // Linear-time INSTREAM parser (CP022): the old version re-concatenated and re-parsed the whole payload on every
    // data event (quadratic: ~80 s for 100 MB, wrongly blamed on the server in KNOWN_ISSUES #21). Only the
    // first 64 KiB of the payload is kept, which is all `decide` needs (it looks for the EICAR marker).
    const KEEP = 64 * 1024;
    let buf = Buffer.alloc(0), state = "cmd", need = 0, left = 0; const head = [];  let headLen = 0;
    sock.on("error", () => {});
    sock.on("data", (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      for (;;) {
        if (state === "cmd") {
          if (buf.length < 10) return;
          if (!buf.subarray(0, 10).equals(Buffer.from("zINSTREAM\0"))) return;
          buf = buf.subarray(10); state = "len";
        } else if (state === "len") {
          if (buf.length < 4) return;
          need = buf.readUInt32BE(0); buf = buf.subarray(4);
          if (need === 0) { sock.end(decide(Buffer.concat(head)) + "\0"); return; }
          left = need; state = "body";
        } else {
          if (!buf.length) return;
          const take = Math.min(left, buf.length);
          if (headLen < KEEP) { const part = buf.subarray(0, Math.min(take, KEEP - headLen)); head.push(Buffer.from(part)); headLen += part.length; }
          buf = buf.subarray(take); left -= take;
          if (left > 0) return;
          state = "len";
        }
      }
    });
  }).listen(0, "127.0.0.1", () => resolve({ port: srv.address().port, env: { CLAMAV_HOST: "127.0.0.1", CLAMAV_PORT: String(srv.address().port) }, close: () => srv.close() }));
});
