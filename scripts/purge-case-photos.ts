// Deletes case photos that have outlived their purpose: first the ones past retention on a decided
// or closed case, then the objects no case row references at all.
//
// This is the manual door. The sweep runs nightly from order-service (`case-photo-sweep.schedule.ts`);
// the rules, the run and the report are that service's own modules, imported here rather than
// reimplemented - the file this replaces kept its own folder literal, its own retention number and
// its own decided-state list, and a script that runs outside the build is a script whose rules the
// service cannot import.
//
//   npx ts-node -T -r tsconfig-paths/register scripts/purge-case-photos.ts            # dry run
//   npx ts-node -T -r tsconfig-paths/register scripts/purge-case-photos.ts --apply    # deletes
//
// Anything a delete could not remove is printed and left alone: a failed delete is a file that
// stays, and the next run tries again. The exit code is 1 when any file was left behind, so a
// wrapper that checks the code cannot read a partial run as a clean one.
import prisma from "@packages/libs/prisma";
import { CASE_PHOTO_RETENTION_DAYS } from "@packages/libs/imagekit/case-photos";
import { casePhotoSweepDeps } from "../apps/order-service/src/jobs/case-photo-sweep.job";
import { runCasePhotoSweepOnce, sweepReportLines } from "../apps/order-service/src/utils/case-photo-sweep-run";

const main = async () => {
  const apply = process.argv.includes("--apply");
  const report = await runCasePhotoSweepOnce({
    deps: casePhotoSweepDeps(),
    retentionDays: CASE_PHOTO_RETENTION_DAYS,
    apply,
  });
  for (const line of sweepReportLines(report)) console.log(line);
  if (report.missed.length) {
    console.warn(`${report.missed.length} file(s) could not be deleted. Remove them by hand.`);
    for (const miss of report.missed) console.warn(`  ${JSON.stringify(miss)}`);
    process.exitCode = 1;
  }
};

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
