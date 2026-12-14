# Checkpoint 006 — integrated source candidate, not production-ready
All original route conflicts resolved. Supply allocation/machine posting, repayments, reversals, write-offs and API integration staged. No actual server or database tests yet. Do not run against historical or production data. Migration apply remains disabled; review ../../_development/CUTOVER_PLAN.md first.

Safe source-only checks (Node 22, TypeScript globally installed for import checks):
```
node --test tests/phase2-infrastructure.test.js tests/phase3-model-contract.test.js tests/phase4-allocation-services.test.js tests/phase5-integration-contract.test.js tests/serial.test.js tests/supply-history.test.js tests/supply-obligation-rules.test.js
NODE_PATH=$(npm root -g) node tests/check-phase2-source.cjs
NODE_PATH=$(npm root -g) node tests/check-local-bindings.cjs
python tests/supply-import-reader.test.py
```
Backend `npm ci` blocked in this environment. Once installed, actual model/HTTP tests with isolated disposable replica-set database only. Some old tests expect legacy StoreItem ownership or MachineAssignment and need updated fixtures; inspect scripts before execution. Do not run legacy write migration scripts. See ../../_development/RELEASE_STATUS.md and NEXT_STEPS.md.
