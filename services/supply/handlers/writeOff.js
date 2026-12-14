import {requireStockTransaction} from "../allocationContract.js";
import Obligation from '../../../models/Obligation.js';
import SupplyLedger from '../../../models/SupplyLedger.js';
import { REQUEST_KINDS, fail, needText, parseQuantity } from '../../../utils/supplyRules.js';
import { isObjectIdString } from '../../../utils/normalize.js';
import { inSession, insertOne, so, assertPostingPeriodOpen } from '../context.js';

const validate = (input, files) => {
  const quantity = parseQuantity(input.quantity);
  if (!quantity) throw fail(422, 'INVALID_QUANTITY', 'Enter a positive whole quantity.');
  if (input.stockTreatment !== 'debt_only') throw fail(422, 'STOCK_TREATMENT_REQUIRED', 'Explicitly select debt-only treatment. Physical adjustments need separate approval.');
  if (!['lender_consent', 'contractual_legal_authority'].includes(input.authorityType)) throw fail(422, 'AUTHORITY_REQUIRED', 'Select lender consent or contractual/legal authority.');
  if (!files.length) throw fail(422, 'EVIDENCE_REQUIRED', 'Attach documented authority and evidence of unsuccessful recovery.');
  if (![true,false,'true','false'].includes(input.financialReferenceApplicable)) throw fail(422,'FINANCIAL_TREATMENT_REQUIRED','State whether a financial reference is applicable.');
  const applicable=input.financialReferenceApplicable===true||input.financialReferenceApplicable==='true';
  const financialReference=applicable?needText(input.financialReference,'Financial reference','FINANCIAL_REFERENCE_REQUIRED'):'';
  return { quantity, stockTreatment: input.stockTreatment, authorityType: input.authorityType,
    authorityReference: needText(input.authorityReference, 'Authority reference', 'AUTHORITY_REQUIRED'),
    recoveryEvidence: needText(input.recoveryEvidence, 'Unsuccessful recovery evidence reference', 'RECOVERY_REQUIRED'),
    financialReferenceApplicable: applicable, financialReference };
};
export const writeOffHandler = {
  kind: REQUEST_KINDS.WRITE_OFF,
  assertMayRequest(actor) { if (!['administrator','superadmin'].includes(actor.role)) throw fail(403,'ADMIN_REQUIRED','Admin access required.'); },
  async submit(ctx, input, files) {
    const payload = validate(input, files);
    const reason = needText(input.reason, 'Write-off reason', 'REASON_REQUIRED');
    if (!isObjectIdString(String(input.obligationId ?? ''))) throw fail(422,'INVALID_OBLIGATION','Select an obligation.');
    const ob = await inSession(Obligation.findById(input.obligationId), ctx);
    if (!ob || !ob.sourceAllocation || ob.status !== 'open' || ob.outstanding < payload.quantity) throw fail(409,'EXCESS_WRITE_OFF','Quantity exceeds the open obligation.');
    return { subject: ob._id, payload, reason };
  },
  async approve(ctx, approval) {
    requireStockTransaction(ctx);
    await assertPostingPeriodOpen(ctx);
    const p = validate(approval.payload, approval.evidence);
    needText(approval.reason, 'Write-off reason', 'REASON_REQUIRED');
    const ob = await inSession(Obligation.findById(approval.subject), ctx);
    if (!ob || !ob.sourceAllocation || ob.status !== 'open' || ob.outstanding < p.quantity) throw fail(409,'EXCESS_WRITE_OFF','Quantity exceeds the open obligation.');
    const outstanding = ob.outstanding - p.quantity;
    const changed = await Obligation.updateOne({_id:ob._id,status:'open',outstanding:ob.outstanding}, {$set:{outstanding,status:outstanding ? 'open':'settled'}}, so(ctx));
    if (!changed.modifiedCount) throw fail(409,'OBLIGATION_CHANGED','Obligation changed. Retry.');
    const row = await insertOne(SupplyLedger, { sourceAllocation:ob.sourceAllocation,client:ob.sourceClient, machineAssignment:ob.machineAssignment, sourceMachineSerial:ob.sourceMachineSerial,
      serialNumber:ob.serialNumber, goodsSupplied:ob.goodsSupplied, qtyChange:p.quantity, type:'write_off', relatedSupply:ob.originSupply, relatedLine:ob.originLine,
      note:approval.reason, sourceKind:'debt_only', obligation:ob._id, approval:approval._id, createdBy:approval.requestedBy, writeOff:p }, ctx);
    return { obligationId:ob._id, ledgerId:row._id, outstanding, stockTreatment:'debt_only' };
  }
};
