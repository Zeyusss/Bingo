// One run of the case-photo sweep, with everything it touches passed in.
//
// The rules - what may go, and under which rule - are in `case-photo-sweep.ts`. This file is the
// run: list the folder, read the cases and the open disputes, plan, then delete and clear the rows
// that named what went. It used to be the body of `scripts/purge-case-photos.mjs`, which the job
// could only reach by spawning a path resolved from the working directory - and the service image
// ships no `scripts/` directory, so in the container that path was `/app/scripts/purge-case-photos.mjs`
// and every nightly run failed with ENOENT while deleting nothing.
//
// Every side effect is a dependency here rather than an import, for the reason the release sweep
// learned the same way: a run whose failure can only be produced by a provider cannot be tested at
// all, and the arms that matter here are the ones that fail - a delete that throws, a listing that
// cannot be paged, a row that still names a photo that is gone.
import {
  planSweep,
  remainingPhotos,
  type CaseRowForSweep,
  type FolderFile,
  type SweepPlan,
} from "./case-photo-sweep";

export type SweepMiss = { caseId?: string; fileId?: string | null; path?: string | null; reason: string };

export type SweepRunReport = {
  applied: boolean;
  plan: SweepPlan;
  deleted: number;
  cleared: number;
  held: number;
  heldPhotos: number;
  missed: SweepMiss[];
  caseRows: number;
  folderFiles: number;
  retentionDays: number;
};

export type SweepDeps = {
  /** Every file in the case-photo folder, paged to the end. */
  listFiles: () => Promise<FolderFile[]>;
  /** Delete one object by the provider's own id. Throws when the provider refuses. */
  deleteFile: (fileId: string) => Promise<void>;
  /** Every case row, whatever its status, with the fields the plan reads. */
  loadCases: () => Promise<CaseRowForSweep[]>;
  /** Every order with a dispute the provider still has open. */
  loadOpenDisputeOrderIds: () => Promise<Set<string>>;
  /** Write back the photos a row keeps after its deleted ones were taken out. */
  clearCasePhotos: (caseId: string, photos: unknown) => Promise<void>;
};

/**
 * Run the sweep once.
 *
 * Retention first, orphans second, and the row cleared in the same run that deleted the object:
 * without the clear the sweep never converges, because the next run plans the same photo again and
 * the provider refuses a delete for an object that is gone.
 *
 * A failed delete is a miss, not a stop: the file that stays is the point of the record, and the
 * caller reports a run with any miss as a failure. A dry run deletes nothing and reports what it
 * would have taken, which is what the CLI does by default.
 */
export const runCasePhotoSweepOnce = async (input: {
  deps: SweepDeps;
  retentionDays: number;
  apply: boolean;
  now?: Date;
}): Promise<SweepRunReport> => {
  const { deps, retentionDays, apply } = input;
  const now = input.now ?? new Date();

  const cases = await deps.loadCases();
  const files = await deps.listFiles();
  const heldOrderIds = await deps.loadOpenDisputeOrderIds();
  const plan = planSweep({ cases, files, now, retentionDays, heldOrderIds });

  const missed: SweepMiss[] = [];
  let deleted = 0;
  let cleared = 0;

  if (apply) {
    const byCase = new Map(cases.map((row) => [row.id, row]));
    const deletedPerCase = new Map<string, (string | null)[]>();
    for (const photo of plan.retention) {
      if (!photo.fileId) {
        missed.push({
          caseId: photo.caseId,
          path: photo.path,
          reason: "retention: the row carries no fileId to delete",
        });
        continue;
      }
      try {
        await deps.deleteFile(photo.fileId);
        deleted += 1;
        const keys = deletedPerCase.get(photo.caseId) ?? [];
        keys.push(photo.fileId, photo.path);
        deletedPerCase.set(photo.caseId, keys);
      } catch (error: any) {
        missed.push({
          caseId: photo.caseId,
          fileId: photo.fileId,
          path: photo.path,
          reason: `delete failed: ${error?.message ?? error}`,
        });
      }
    }

    for (const [caseId, keys] of deletedPerCase) {
      const row = byCase.get(caseId);
      try {
        await deps.clearCasePhotos(caseId, remainingPhotos(row?.photos, keys));
        cleared += 1;
      } catch (error: any) {
        missed.push({ caseId, reason: `the row still names a deleted photo: ${error?.message ?? error}` });
      }
    }

    for (const file of plan.orphans) {
      if (!file.fileId) {
        missed.push({ path: file.path, reason: "orphan: the listing carries no fileId to delete" });
        continue;
      }
      try {
        await deps.deleteFile(file.fileId);
        deleted += 1;
      } catch (error: any) {
        missed.push({ fileId: file.fileId, path: file.path, reason: `delete failed: ${error?.message ?? error}` });
      }
    }
  }

  return {
    applied: apply,
    plan,
    deleted,
    cleared,
    held: plan.heldCases.length,
    heldPhotos: plan.heldCases.reduce((total, row) => total + row.photos, 0),
    missed,
    caseRows: cases.length,
    folderFiles: files.length,
    retentionDays,
  };
};

/** The run in the words the log, the record and the CLI all print. */
export const sweepReportLines = (report: SweepRunReport): string[] => {
  const lines: string[] = [];
  lines.push(`Case rows: ${report.caseRows}. Files in the folder: ${report.folderFiles}.`);
  lines.push(`Retention cutoff: ${report.plan.cutoff.toISOString()} (${report.retentionDays} days before this run).`);
  if (report.plan.undatedCases.length) {
    lines.push(
      `${report.plan.undatedCases.length} decided or closed case(s) carry photos but no decidedAt, so the sweep cannot date them and will not delete them: ` +
        report.plan.undatedCases.map((row) => row.caseId).join(", ")
    );
  }
  lines.push(`Past retention: ${report.plan.retention.length} photo(s)`);
  for (const photo of report.plan.retention) {
    lines.push(`  ${photo.caseId}  ${photo.fileId ?? "?"}  ${photo.path ?? "?"}  ${photo.reason}`);
  }
  if (report.plan.heldCases.length) {
    lines.push(`Held by an open chargeback: ${report.held} case(s), ${report.heldPhotos} photo(s) left in place`);
    for (const row of report.plan.heldCases) {
      lines.push(`  ${row.caseId}  order ${row.orderId ?? "?"}  ${row.photos} photo(s)  ${row.reason}`);
    }
  }
  if (report.plan.tooNew.length) {
    lines.push(`Inside the grace period or undateable: ${report.plan.tooNew.length} file(s) left alone`);
    for (const file of report.plan.tooNew) {
      lines.push(`  ${file.fileId ?? "?"}  ${file.path ?? "?"}  ${file.reason}`);
    }
  }
  lines.push(`Orphans: ${report.plan.orphans.length} file(s)`);
  for (const file of report.plan.orphans) {
    lines.push(`  ${file.fileId ?? "?"}  ${file.path ?? "?"}  ${file.size ?? "?"} bytes`);
  }
  const total = report.plan.retention.length + report.plan.orphans.length;
  if (!report.applied) {
    lines.push(`Dry run: nothing deleted. Re-run with --apply to delete these ${total} file(s).`);
    return lines;
  }
  lines.push(
    `Deleted ${report.deleted} of ${total} file(s). Cleared the deleted photos from ${report.cleared} case row(s). ` +
      `Held by an open chargeback: ${report.held} case(s), ${report.heldPhotos} photo(s).`
  );
  if (report.missed.length) {
    lines.push(`${report.missed.length} file(s) could not be deleted and were left in place.`);
  }
  return lines;
};
