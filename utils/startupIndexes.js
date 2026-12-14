// Prepare shared models once, using additive indexes for Store/Supply. Preserve
// Schedule's existing sync behavior; never sync the shared stock collections.
export async function prepareIndexes({ scheduleModels, stockModels }) {
  const groups = [[new Set(scheduleModels), "syncIndexes"], [new Set(stockModels), "createIndexes"]];
  const seen = new Set();
  for (const [models, operation] of groups) {
    for (const model of models) {
      if (seen.has(model)) throw new Error(`Model ${model.modelName} appears in multiple startup groups`);
      seen.add(model);
      try { await model.createCollection(); }
      catch (err) { if (err?.code !== 48 && err?.codeName !== "NamespaceExists") throw err; }
      await model[operation]();
    }
  }
}
