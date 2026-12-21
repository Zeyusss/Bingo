// The case-photo sweep holds photos whose order is in an open dispute, and the hold only exists if
// the run passes the disputed order ids into `planSweep`. #2430's cases prove the RULE - given a
// set of ids, a case on one is held and reported - and nothing pinned that the run passes the set
// at all: deleting the `loadOpenDisputeOrderIds()` call and its argument left the whole suite green,
// with the entire hold gone from the run.
//
// This used to read `scripts/purge-case-photos.mjs` as text to see that wiring. That read was a
// stopgap for a `runSweep` that could not be driven from outside `main`, and it cost more than it
// bought: when the script was renamed the spec kept naming the old path, and the suite could not
// even load. The run takes its dependencies now, so these cases drive it and assert what it did.
//
// **What these cases cannot see:** whether the deployed `chargeback_disputes.state` column actually
// carries the values the shared list names, and whether a given provider dispute was written at all.
// That is a question for the database, not for a unit test, and no shape of this spec answers it.

const findMany = jest.fn(async (_args: any) => [] as any[]);
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { chargeback_disputes: { findMany }, order_cases: { findMany: jest.fn(), update: jest.fn() } },
}));
jest.mock("@packages/libs/imagekit", () => ({
  __esModule: true,
  imagekit: { listFiles: jest.fn(), deleteFile: jest.fn() },
}));

import { DISPUTE_DECIDED_STATES } from "../../apps/order-service/src/utils/chargeback-writes-sweep";
import { runCasePhotoSweepOnce } from "../../apps/order-service/src/utils/case-photo-sweep-run";
import { casePhotoSweepDeps } from "../../apps/order-service/src/jobs/case-photo-sweep.job";

const NOW = new Date("2026-12-13T00:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);

const caseRow = (over: Record<string, any> = {}) => ({
  id: "case-1",
  orderId: "order-1",
  status: "decided",
  decidedAt: daysAgo(200),
  photos: [{ fileId: "file-1", path: "/case_photos/a.jpg" }],
  ...over,
});

const deps = (heldOrderIds: string[]) => {
  const deleted: string[] = [];
  return {
    deleted,
    deps: {
      listFiles: async () => [{ fileId: "file-1", filePath: "/case_photos/a.jpg", createdAt: daysAgo(3) }],
      deleteFile: async (fileId: string) => {
        deleted.push(fileId);
      },
      loadCases: async () => [caseRow()],
      loadOpenDisputeOrderIds: async () => new Set(heldOrderIds),
      clearCasePhotos: async () => {},
    },
  };
};

describe("the case-photo sweep passes the disputed orders into the plan", () => {
  it("holds the photos of a case whose order is in the disputed set, and says how many it held", async () => {
    const { deps: d, deleted } = deps(["order-1"]);

    const report = await runCasePhotoSweepOnce({ deps: d, retentionDays: 30, apply: true, now: NOW });

    expect(report.held).toBe(1);
    expect(report.heldPhotos).toBe(1);
    expect(report.deleted).toBe(0);
    expect(deleted).toEqual([]);
  });

  it("sweeps that same case when the disputed set is empty, so the set is what decides", async () => {
    const { deps: d, deleted } = deps([]);

    const report = await runCasePhotoSweepOnce({ deps: d, retentionDays: 30, apply: true, now: NOW });

    expect(report.held).toBe(0);
    expect(report.deleted).toBe(1);
    expect(deleted).toEqual(["file-1"]);
  });

  it("asks the database for the undecided disputes, by the shared list and not a local copy", async () => {
    findMany.mockClear();

    await casePhotoSweepDeps().loadOpenDisputeOrderIds();

    expect(findMany).toHaveBeenCalledTimes(1);
    const where = findMany.mock.calls[0][0]?.where;
    // `notIn` over the shared list, value for value: `in` would hold exactly the decided rows and
    // let every open one through, and `notIn: []` holds everything - both would leave the hold
    // firing on the wrong cases while a weaker assertion stayed green.
    expect(where).toEqual({ state: { notIn: DISPUTE_DECIDED_STATES } });
    expect([...DISPUTE_DECIDED_STATES]).toEqual(["won", "lost", "closed_other"]);
  });
});
