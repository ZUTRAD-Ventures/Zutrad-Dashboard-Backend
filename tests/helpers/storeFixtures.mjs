// Fixtures for the Supply suites under the CURRENT Store model (CP018).
//
// The Supply tests were written when StoreItem carried its own `quantity` and `client`. Today a StoreItem is
// only the catalogue identity: the balance and the owner live in a StockAllocation, the serial must be
// PREFIX-NNNN for the machine's prefix, a Part needs Main/Spare, and Supply lines/repayments name the
// ALLOCATION they draw from. This helper builds exactly that, so a test can say
//     const it = await fx.stockItem({ partNumber: "PN-1", quantity: 10, client: A._id });
// and then use it.allocationId (the stock source) and await fx.quantityOf(it) (its available balance).
// Written directly with the models (like the other fixtures) - not through the HTTP routes - so a test
// controls the exact starting balance. No opening StockMovement is written: the Supply suites do not run
// the Store reconciliation; tests/nfsr-sto-reconciliation.integration.mjs covers that through the routes.
export const createFixtures = async ({ StoreItem, StockAllocation }) => {
  const { ensureMachineCategories, refreshCatalog } = await import("../../services/machineCategories.js");
  const { resolveMachine } = await import("../../utils/machineCatalog.js");
  const { prefixForMachine } = await import("../../utils/serialFormat.js");
  await ensureMachineCategories(); await refreshCatalog(); // the model's validators read the machine catalogue in THIS process
  let seq = 8000; // far from anything a server in the same test might issue

  const stockItem = async ({ machine = "Macsa ID", itemType = "Part", classification, partNumber = "", machinePart = "Printhead", stockCode, quantity = 0, client = null } = {}) => {
    const prefix = prefixForMachine(machine);
    const category = resolveMachine(machine);
    if (!prefix || !category) throw new Error(`fixture: "${machine}" is not a known machine type`);
    const isPart = itemType === "Part";
    const item = await StoreItem.create({
      itemType, machine, machineCategory: category.id, machinePart, stockCode,
      serialNumber: `${prefix}-${String(++seq).padStart(4, "0")}`,
      partNumber: isPart ? partNumber : "",
      classification: isPart ? (classification ?? "Main") : undefined,
    });
    const ownerId = client ? String(client) : null;
    const allocation = await StockAllocation.create({
      item: item._id, ownerType: ownerId ? "client" : "general", ownerId, ownerKey: ownerId ? `client:${ownerId}` : "general", quantity,
    });
    return Object.defineProperty(item, "allocationId", { value: allocation._id, enumerable: true });
  };

  const quantityOf = async (item) => (await StockAllocation.findById(item.allocationId).lean()).quantity;
  const setQuantity = (item, quantity) => StockAllocation.updateOne({ _id: item.allocationId }, { quantity });
  return { stockItem, quantityOf, setQuantity };
};
