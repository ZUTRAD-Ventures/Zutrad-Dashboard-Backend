// Shared application error; safe for pure rule modules without database dependencies.
export class Abort extends Error {
  constructor(status, body) { super(body.message); this.status = status; this.body = body; }
}
