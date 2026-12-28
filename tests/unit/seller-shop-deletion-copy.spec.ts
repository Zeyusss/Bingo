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

  it("invalidates the seller query from each mutation's success path, and not from its failure path", () => {
    // The gate reads the cached seller, and neither mutation used to move it: after a successful
    // delete the toast said "you can restore it" over a panel that still said "Available only after
    // you schedule a deletion" with Restore disabled, and after a successful restore the row kept
    // offering to cancel a deletion that no longer existed - which walks the seller back into the
    // 403 the gate exists to prevent. One invalidation per mutation, on the key the hook uses.
    //
    // Read per mutation rather than counted across the file. A count of two call sites cannot tell
    // an `onSuccess` from an `onError`: a call moved from one to the other leaves the count at two,
    // which is what the case that used to sit here asserted and what this one replaces.
    //
    // The blocks are found by the endpoint each one calls, not by how many there are: a third
    // mutation added to the page is not a regression, and a case that reds on it is a case somebody
    // loosens in a hurry. Each block is also required to carry both handlers before either is
    // sliced - `indexOf` returns -1 for a missing marker, which would make `success` the rest of
    // the block and `failure` its last character, and `not.toMatch` on one character proves
    // nothing. A mutation that loses its `onError` has to fail here, not pass quietly.
    const blocks = page.split("useMutation({").slice(1);
    const mutationCalling = (endpoint: string) => {
      const block = blocks.find((candidate) => candidate.includes(endpoint));
      if (!block) throw new Error(`no useMutation block calls ${endpoint}`);
      return block;
    };
    for (const endpoint of ["/seller/api/delete", "/seller/api/restore"]) {
      const block = mutationCalling(endpoint);
      expect(block).toContain("onSuccess");
      expect(block).toContain("onError");
      const success = block.slice(block.indexOf("onSuccess"), block.indexOf("onError"));
      const failure = block.slice(block.indexOf("onError"));
      expect(success).toMatch(/invalidateQueries\(\{ queryKey: createQueryKey\("seller"\) \}\)/);
      expect(failure).not.toMatch(/invalidateQueries/);
    }
  });

  it("keeps the deletion soft, as the job does", () => {
    expect(read(JOB)).toMatch(/SOFT DELETE ONLY/);
  });
});
