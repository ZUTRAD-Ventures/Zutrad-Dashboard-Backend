import { writeOffHandler } from "./handlers/writeOff.js";
import { bulkReversalHandler } from "./handlers/bulkReversal.js";
import { registerHandler } from "./lifecycle.js";
import { supplyHandler } from "./handlers/supply.js";
import { supplyReversalHandler } from "./handlers/supplyReversal.js";
import { repaymentHandler } from "./handlers/repayment.js";
import { settlementReversalHandler } from "./handlers/settlementReversal.js";

// Adding a requirement that needs a second approver = writing one more handler and
// registering it here. The routes, the approval queue and the audit trail need no change.
[writeOffHandler, bulkReversalHandler, supplyHandler, supplyReversalHandler, repaymentHandler, settlementReversalHandler].forEach(registerHandler);

export { submitRequest, decideRequest, withdrawRequest, registeredKinds } from "./lifecycle.js";
