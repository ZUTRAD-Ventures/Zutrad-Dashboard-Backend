// NFSR-STO-003: share one expensive read between concurrent requests WITHOUT ever serving old data.
//
// The Store list rebuilds every row (items + allocations + assignments + owed units) on each
// request, so 20 simultaneous users cost 20 full loads. Here a request only ever receives a
// load that STARTED AFTER it arrived, so the answer reflects everything committed before the
// request was made (nothing is cached, nothing needs invalidating):
//   * no load running            -> start one now;
//   * a load is already running  -> it began before this request, so it cannot be used; wait for
//                                   it to finish, then run ONE fresh load that every request that
//                                   arrived meanwhile shares.
// A burst of any size therefore costs at most two loads. The result object is shared between the
// callers, so it must be treated as read-only.
export const createFreshCoalescer = (load) => {
  let running = null;   // the load in progress
  let trailing = null;  // the single follow-up load that late arrivals share
  const start = () => {
    const p = Promise.resolve().then(load);
    running = p;
    const clear = () => { if (running === p) running = null; };
    p.then(clear, clear);
    return p;
  };
  return () => {
    if (!running) return start();
    if (!trailing) {
      const current = running;
      trailing = new Promise((resolve, reject) => {
        const go = () => { trailing = null; start().then(resolve, reject); };
        current.then(go, go);
      });
    }
    return trailing;
  };
};
