// Compatibility shim. Serial issuance now lives in ONE module, services/serialAllocator.js
// (NFSR-STO-009). Nothing new should be added here; import from the allocator directly.
export {
  SerialError, allocateSerials, claimBlock, ensureCounter, ensureSerialCounters, isReserved, peekNextSerial,
  prefixHasReservations, raiseSequence, readCounters, readReservations, releaseUnusedCounter, reserveMissing,
  reserveSerials, takenAmong,
} from "../services/serialAllocator.js";
