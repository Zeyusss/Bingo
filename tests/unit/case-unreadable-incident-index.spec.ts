// A module client is built at import time by packages/libs/prisma, so it is mocked here: this spec
// exercises a pure function and must not need a database to import it.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

// The index shapes the alert path needs, as a pure function.
//
// The probe itself is one `listIndexes` read; what it decides is here, because the shapes are the
// part that must not be approximate: an index with an extra key column, a different column order, a
// partial filter or a sparse flag is a different index, and accepting one of them would let the
// once-only guarantee be a comment. The integration spec proves the read; this proves the rules.
const { indexShapeProblem } = require("../../apps/order-service/src/utils/case-unreadable-incidents");

const good = (): any[] => [
  { name: "_id_", key: { _id: 1 } },
  { name: "caseId_1_repairEventId_1", key: { caseId: 1, repairEventId: 1 }, unique: true },
  { name: "resolvedAt_1_observedAt_1", key: { resolvedAt: 1, observedAt: 1 } },
];

it("accepts the two exact indexes and nothing else", () => {
  expect(indexShapeProblem(good())).toBeNull();
});

it("refuses a unique index with an extra key column", () => {
  const indexes = good();
  indexes[1] = { key: { caseId: 1, repairEventId: 1, field: 1 }, unique: true };
  expect(String(indexShapeProblem(indexes))).toContain("(caseId, repairEventId)");
});

it("refuses a unique index whose columns are in the other order", () => {
  const indexes = good();
  indexes[1] = { key: { repairEventId: 1, caseId: 1 }, unique: true };
  expect(String(indexShapeProblem(indexes))).toContain("(caseId, repairEventId)");
});

it("refuses a unique index that is partial or sparse", () => {
  for (const extra of [{ partialFilterExpression: { repairEventId: { $exists: true } } }, { sparse: true }]) {
    const indexes = good();
    indexes[1] = { key: { caseId: 1, repairEventId: 1 }, unique: true, ...extra };
    expect(String(indexShapeProblem(indexes))).toContain("(caseId, repairEventId)");
  }
});

it("refuses an index that is not unique, however right its columns are", () => {
  const indexes = good();
  indexes[1] = { key: { caseId: 1, repairEventId: 1 } };
  expect(String(indexShapeProblem(indexes))).toContain("(caseId, repairEventId)");
});

it("says nothing about a scan index, because this cut needs none", () => {
  // Nothing here filters on resolvedAt or observedAt, so requiring that index would refuse every
  // alert on a database holding exactly what this code uses.
  const indexes = [{ key: { caseId: 1, repairEventId: 1 }, unique: true }];
  expect(indexShapeProblem(indexes)).toBeNull();
});
