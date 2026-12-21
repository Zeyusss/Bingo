// The case-photo sweep had no executor: the script existed, its retention half was pinned, and
// nothing ran it. These cases drive the runner that does.
//
// They also pin the defect the reviewer found in the first cut of this file. The executor spawned
// `scripts/purge-case-photos.mjs` from `process.cwd()`, and Dockerfile.service copies
// `node_modules`, `prisma` and `apps/${SERVICE}/dist` into `/app` - no `scripts/` - so every
// nightly run failed with ENOENT while deleting nothing. Every case here passed `cwd: "/srv/app"`
// and never saw it: green where it was tested, broken where it ran. The run is in-process now, and
// the first case reads the source to keep it that way.
// The job reads the provider and the database at module scope; this spec drives the run with its
// own dependencies, so both are stubbed to nothing.
const prismaMock: any = {
  chargeback_disputes: { findMany: jest.fn(async () => []) },
  order_cases: { findMany: jest.fn(async () => []), update: jest.fn(async () => ({})) },
};
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: prismaMock }));
jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { listFiles: jest.fn(), deleteFile: jest.fn() },
}));

import { readFileSync } from "fs";
import { join } from "path";
import { runCasePhotoSweep, casePhotoSweepDeps } from "../../apps/order-service/src/jobs/case-photo-sweep.job";
import { runCasePhotoSweepOnce } from "../../apps/order-service/src/utils/case-photo-sweep-run";

const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");
// The source without its comments: the defect is named in the job's own header, and an assertion
// on the raw text would red on the explanation rather than on the code.
const code = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");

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

const listed = (fileId: string, path: string, createdAt = daysAgo(3)) => ({ fileId, filePath: path, createdAt });

const deps = (over: Record<string, any> = {}) => {
  const deleted: string[] = [];
  const cleared: { caseId: string; photos: unknown }[] = [];
  return {
    deleted,
    cleared,
    deps: {
      listFiles: async () => [listed("file-1", "/case_photos/a.jpg")],
      deleteFile: async (fileId: string) => {
        deleted.push(fileId);
      },
      loadCases: async () => [caseRow()],
      loadOpenDisputeOrderIds: async () => new Set<string>(),
      clearCasePhotos: async (caseId: string, photos: unknown) => {
        cleared.push({ caseId, photos });
      },
      ...over,
    },
  };
};

describe("the case-photo sweep's executor", () => {
  it("runs in the service, with no child process and no path resolved from a working directory", () => {
    // The finding this cut was refused for. A spawn here is a path the deploy does not have.
    const job = code(read("apps/order-service/src/jobs/case-photo-sweep.job.ts"));
    expect(job).not.toContain("child_process");
    expect(job).not.toContain("process.cwd()");
    expect(job).not.toContain("purge-case-photos.mjs");
    // And the rules it runs are the service's own module, imported rather than spawned.
    expect(job).toContain('from "../utils/case-photo-sweep-run"');
  });

  it("deletes what the plan names, clears the row, and reports what the run was", async () => {
    const fake = deps();
    const result = await runCasePhotoSweep({ deps: fake.deps, now: NOW });

    expect(result.status).toBe("Success");
    expect(fake.deleted).toEqual(["file-1"]);
    expect(fake.cleared).toHaveLength(1);
    expect(fake.cleared[0].photos).toEqual([]);
    expect(result.details).toMatchObject({ applied: true, deleted: 1, cleared: 1, missed: 0 });
  });

  it("holds a case whose order carries an open chargeback, and says how many photos that held", async () => {
    const fake = deps({ loadOpenDisputeOrderIds: async () => new Set(["order-1"]) });
    const result = await runCasePhotoSweep({ deps: fake.deps, now: NOW });

    expect(fake.deleted).toEqual([]);
    expect(result.details).toMatchObject({ heldCases: 1, heldPhotos: 1, retentionCandidates: 0 });
  });

  it("records a refused delete as a miss and fails the run, because the file that stays is the point", async () => {
    const fake = deps({
      deleteFile: async () => {
        throw new Error("the provider refused to delete file-1");
      },
    });
    const result = await runCasePhotoSweep({ deps: fake.deps, now: NOW });

    expect(result.status).toBe("Failed");
    expect(result.error).toContain("could not be deleted");
    expect(result.details).toMatchObject({ deleted: 0, missed: 1 });
    // The row is not cleared of a photo that is still there: the page would sign a URL for nothing.
    expect(fake.cleared).toEqual([]);
  });

  it("fails the run when the folder cannot be listed at all", async () => {
    const fake = deps({
      listFiles: async () => {
        throw new Error("imagekit said 502");
      },
    });
    const result = await runCasePhotoSweep({ deps: fake.deps, now: NOW });
    expect(result.status).toBe("Failed");
    expect(result.error).toContain("502");
  });

  it("deletes nothing on a dry run and says what it would have taken", async () => {
    const fake = deps();
    const report = await runCasePhotoSweepOnce({ deps: fake.deps as any, retentionDays: 120, apply: false, now: NOW });
    expect(fake.deleted).toEqual([]);
    expect(report.plan.retention).toHaveLength(1);
    expect(report.applied).toBe(false);
  });

  it("turns the provider's refusal into a throw, so a file that stayed is a miss and not a success", async () => {
    // `deleteCasePhoto` answers false rather than throwing, and a false that is passed through as
    // "deleted" is a run that reports success over a file the retention rule still has not taken.
    const { imagekit } = require("@packages/libs/imagekit");
    imagekit.deleteFile.mockRejectedValueOnce(new Error("the provider said no"));
    const real = casePhotoSweepDeps();
    await expect(real.deleteFile("file-1")).rejects.toThrow(/refused to delete file-1/);

    imagekit.deleteFile.mockResolvedValueOnce({});
    await expect(real.deleteFile("file-1")).resolves.toBeUndefined();
  });

  it("asks the database for the hold's orders with the where clause that IS the rule", async () => {
    // The case above injects its own `loadOpenDisputeOrderIds`, so the query that decides which
    // orders keep their photos is never exercised - flipping `notIn` to `in` left every case green.
    // That is the shape this cut was refused for once already: the machinery asserted, the rule
    // not. Here the real dependency is called and the query is read off the client.
    prismaMock.chargeback_disputes.findMany.mockClear();
    prismaMock.chargeback_disputes.findMany.mockResolvedValueOnce([{ orderId: "order-1" }, { orderId: null }]);
    const real = casePhotoSweepDeps();
    const held = await real.loadOpenDisputeOrderIds();

    expect(prismaMock.chargeback_disputes.findMany).toHaveBeenCalledWith({
      where: { state: { notIn: ["won", "lost", "closed_other"] } },
      select: { orderId: true },
    });
    // `notIn` is the rule, not a detail: a row holding a state this tree does not write is not an
    // answer, so it holds the photos. `in` would delete them.
    expect(held).toEqual(new Set(["order-1"]));
  });

  it("builds its real dependencies from the provider and the database, not from a script path", () => {
    const real = casePhotoSweepDeps();
    expect(Object.keys(real).sort()).toEqual([
      "clearCasePhotos",
      "deleteFile",
      "listFiles",
      "loadCases",
      "loadOpenDisputeOrderIds",
    ]);
  });
});
