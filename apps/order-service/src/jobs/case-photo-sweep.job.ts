// The executor for the case-photo sweep.
//
// The rules live in `../utils/case-photo-sweep.ts` and the run in `../utils/case-photo-sweep-run.ts`,
// both inside the service's own build. This file only wires them to the provider and the database.
//
// It used to spawn `scripts/purge-case-photos.mjs`, resolved from `process.cwd()`. That is the
// defect the reviewer found: Dockerfile.service copies `node_modules`, `prisma`, `apps/${SERVICE}/dist`
// and nothing else, so in the container the path was `/app/scripts/purge-case-photos.mjs`, the child
// emitted ENOENT, and the schedule recorded a Failed run every night at 03:00 while deleting nothing.
// A spec that passed `cwd: "/srv/app"` could never see it: the shape was green where it was tested
// and broken where it ran.
//
// Importing the rules is not copying them. The copy the old comment feared was a second TS
// implementation beside a script that kept its own literals; one module imported by both the run and
// the CLI is one copy, and it is testable from this service's own spec instead of a child's exit code.
import prisma from "@packages/libs/prisma";
import { imagekit } from "@packages/libs/imagekit";
import { CASE_PHOTO_FOLDER, CASE_PHOTO_RETENTION_DAYS, deleteCasePhoto } from "@packages/libs/imagekit/case-photos";
import { DISPUTE_DECIDED_STATES } from "../utils/chargeback-writes-sweep";
import { runCasePhotoSweepOnce, sweepReportLines, type SweepDeps } from "../utils/case-photo-sweep-run";

export type CasePhotoSweepResult = {
  status: "Success" | "Failed";
  error?: string;
  details: Record<string, unknown>;
};

// The provider pages at 1000; asking for the same page again after a short one would spin.
const PAGE = 1000;

const listFolder = async () => {
  const files: { fileId?: string | null; filePath?: string | null; size?: number | null; createdAt?: string | null }[] = [];
  let skip = 0;
  for (;;) {
    const page = await imagekit.listFiles({ path: CASE_PHOTO_FOLDER, limit: PAGE, skip });
    if (!page.length) break;
    files.push(...(page as any[]));
    if (page.length < PAGE) break;
    skip += page.length;
  }
  return files;
};

/**
 * The real dependencies: the provider for the objects, the database for the rows.
 *
 * Exported because the CLI runs the same sweep, and a second set of these would be a second
 * definition of what the run touches - the shape this file exists to remove.
 */
export const casePhotoSweepDeps = (): SweepDeps => ({
  listFiles: listFolder,
  deleteFile: async (fileId: string) => {
    // `deleteCasePhoto` answers false rather than throwing, so a refusal has to be turned back
    // into one here: the run records a miss per file, and a swallowed false would report a delete
    // that never happened as one that did.
    const removed = await deleteCasePhoto(fileId);
    if (!removed) throw new Error(`the provider refused to delete ${fileId}`);
  },
  loadCases: () =>
    prisma.order_cases.findMany({
      select: { id: true, orderId: true, status: true, decidedAt: true, photos: true },
    }) as any,
  loadOpenDisputeOrderIds: async () => {
    // A chargeback is opened against the order's payment rather than against the case, so it can
    // arrive after the case was decided - the one reader the retention window does not account for.
    // Only a state that is not an answer holds the photos; a row carrying a state this tree does
    // not write is not an answer either, which is why the hold is `notIn` rather than `state: open`.
    const rows = await prisma.chargeback_disputes.findMany({
      where: { state: { notIn: DISPUTE_DECIDED_STATES as unknown as string[] } },
      select: { orderId: true },
    });
    return new Set(rows.map((row: any) => row.orderId).filter(Boolean));
  },
  clearCasePhotos: async (caseId: string, photos: unknown) => {
    await prisma.order_cases.update({ where: { id: caseId }, data: { photos: photos as any } });
  },
});

/**
 * Run the sweep once, with `--apply`, and answer what the run was.
 *
 * A run with any miss is a failure even when it deleted what it came to delete: a file that could
 * not be removed stays, and the retention rule is still unenforced for it. Reporting that as a
 * success because work happened is the "zero reads as fine" shape the release sweep's outcome was
 * fixed out of.
 */
export const runCasePhotoSweep = async (options: { deps?: SweepDeps; now?: Date } = {}): Promise<CasePhotoSweepResult> => {
  try {
    const report = await runCasePhotoSweepOnce({
      deps: options.deps ?? casePhotoSweepDeps(),
      retentionDays: CASE_PHOTO_RETENTION_DAYS,
      apply: true,
      now: options.now,
    });
    const details = {
      applied: true,
      deleted: report.deleted,
      cleared: report.cleared,
      heldCases: report.held,
      heldPhotos: report.heldPhotos,
      retentionCandidates: report.plan.retention.length,
      orphans: report.plan.orphans.length,
      undatedCases: report.plan.undatedCases.length,
      missed: report.missed.length,
      misses: report.missed.slice(0, 20),
      report: sweepReportLines(report),
    };
    if (report.missed.length) {
      return {
        status: "Failed",
        error: `${report.missed.length} file(s) could not be deleted and stay in the folder`,
        details,
      };
    }
    return { status: "Success", details };
  } catch (error: any) {
    // A listing, a row read or the plan itself failed: nothing about that run is known, and saying
    // "failed" with the error is the only honest record.
    return { status: "Failed", error: String(error?.message ?? error), details: { applied: true } };
  }
};
