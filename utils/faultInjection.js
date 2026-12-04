// NFSR-SCH-001: test-only fault injection.
//
// The reliability tests need to make ONE write step of a correction fail and then
// check that nothing was half-saved. Production code calls maybeFail("<step>") at
// each write step; it does nothing unless the server was started with
// SCHEDULE_FAULT_INJECTION=1 (the integration tests do that, nothing else should).
//
// Steps used by the Schedule routes:
//   claim, task_update, history, audit, outbox, commit      (inside the atomic save)
//   notify_delivery                                          (after the save committed)
export const faultInjectionEnabled = process.env.SCHEDULE_FAULT_INJECTION === "1";

let armed = null; // { step, remaining }

export const armFault = (step, times = 1) => {
  armed = step ? { step, remaining: times } : null;
};
export const currentFault = () => (armed ? { ...armed } : null);

export class InjectedFault extends Error {
  constructor(step) {
    super(`Injected failure at step "${step}".`);
    this.name = "InjectedFault";
    this.step = step;
  }
}

export const maybeFail = (step) => {
  if (!faultInjectionEnabled || !armed || armed.step !== step) return;
  if (armed.remaining <= 0) return;
  armed.remaining -= 1;
  throw new InjectedFault(step);
};
