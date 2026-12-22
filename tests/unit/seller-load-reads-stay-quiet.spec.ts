// A wiring case, and it says so: the three withdrawals reads and the sidebar's unread-count poll
// each carry `quiet`, so the interceptor's 429 and 5xx toasts stay off a failure the screen already
// states. The mechanism is held behaviourally next door in seller-429-quiet-load-toasts.spec.ts;
// what this one holds is that the flag is still on the requests, which is the half a refactor drops
// without any test going red.
//
// Read as source rather than mounted: mounting the withdrawals page needs its three reads, the
// wallet query client, the sidebar and the router, and a case that needs all four is a case that
// gets deleted the first time one of them moves. The cost is honest - this reds on a rewording of
// the call, not on a behaviour change - and it is the same trade layer-ladder.spec.ts makes.
import { readFileSync } from "fs";
import { join } from "path";

const root = join(__dirname, "..", "..");
const read = (relative: string) => readFileSync(join(root, relative), "utf8");

describe("the seller's load-time reads stay quiet", () => {
  it("marks each withdrawals read quiet, because the panel states the reason itself", () => {
    const page = read("apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page.tsx");
    expect(page).toContain("fetchSellerWallet({ quiet: true })");
    expect(page).toContain('"/order/api/seller/payout-destinations", {\n        requestOptions: { quiet: true },');
    expect(page).toContain('"/order/api/seller/withdrawals", {\n        requestOptions: { quiet: true },');
  });

  it("marks the unread-count poll quiet, app-wide, because a stale badge is the visible sign", () => {
    const sidebar = read("apps/seller-ui/src/shared/components/sidebar/sidebar.tsx");
    expect(sidebar).toContain('"/seller/api/get-seller-notifications?limit=1&status=Unread",\n        { requestOptions: { quiet: true } }');
  });
});
