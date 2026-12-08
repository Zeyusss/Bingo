// The shop deletion panel promised things the deletion does not do.
//
// Row 1036. One panel on /dashboard/settings said "Once you schedule your shop
// for deletion, there is no going back", offered a working Restore button beside
// it, and described the delete as "Permanently delete your shop and all
// associated data". Restoring is a real 28-day window (seller-service
// controllers/seller/shop.ts: "Cannot restore. The 28-day recovery period has
// expired."), the job that runs at the end is soft delete only
// (jobs/shop-deletion.job.ts logs "SOFT DELETE ONLY mode - No permanent
// deletions will occur"), and the API's own message says "Nothing is erased".
// The modal repeated it: "This action cannot be undone", "will permanently
// remove", "will be permanently deleted on this date".
//
// The copy here has to match the code, so it is pinned to the code in both
// directions: the false claims are gone from this file, and the strings that
// remain name the 28 days the API enforces. The restore control is pinned to
// the state that makes it work - the API refuses with "Shop is not scheduled for
// deletion" when nothing is scheduled, so the button must be inert until there
// is a deletion to restore.
import { readFileSync } from "fs";
import { join } from "path";

const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");
const PAGE = "apps/seller-ui/src/app/(routes)/dashboard/settings/page.tsx";
const SHOP = "apps/seller-service/src/controllers/seller/shop.ts";
const JOB = "apps/seller-service/src/jobs/shop-deletion.job.ts";

describe("the shop deletion panel says what the deletion does", () => {
  const page = read(PAGE);

  it("does not tell the seller deletion cannot be undone", () => {
    expect(page).not.toMatch(/no going back/i);
    expect(page).not.toMatch(/cannot be undone/i);
  });

  it("does not promise permanent deletion or erased data", () => {
    expect(page).not.toMatch(/permanently delete/i);
    expect(page).not.toMatch(/permanently removed/i);
    expect(page).not.toMatch(/permanently deleted/i);
    expect(page).not.toMatch(/all associated data/i);
  });

  it("names the restore window the API enforces", () => {
    expect(page).toMatch(/28 days/);
    expect(read(SHOP)).toMatch(/28-day recovery period/);
  });

  it("does not enable Restore while nothing is scheduled", () => {
    expect(read(SHOP)).toMatch(/Shop is not scheduled for deletion/);
    const disabled = /disabled=\{[^}]*deletionScheduled[^}]*\}/.exec(page);
    expect(disabled).not.toBeNull();
    expect(disabled![0]).toMatch(/!deletionScheduled/);
  });

  it("keeps the deletion soft, as the job does", () => {
    expect(read(JOB)).toMatch(/SOFT DELETE ONLY/);
  });
});
