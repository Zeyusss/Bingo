// Row 104 of the merged audit: the seller-ui demo page shipped, reachable by URL
// at /verification-demo, and rendered four invented sellers - john@example.com
// and friends - as if they were shop data on a real screen.
//
// It is deleted rather than gated behind a build flag: nothing in the repository
// linked to it (a grep of the whole tree at ce03604 finds no reference outside
// the file itself, no nav entry, no sitemap, no e2e step), so the route had no
// caller and the only thing a flag would preserve is the risk of it being turned
// on. This test is the guard that keeps the page from coming back by accident -
// a demo file is exactly what gets restored from a stash or copied back in
// during the next redesign.
import { existsSync } from "fs";
import { join } from "path";

const DEMO_PAGE = join(
  __dirname,
  "../../apps/seller-ui/src/app/(routes)/verification-demo/page.tsx",
);

it("does not ship the seller verification demo page", () => {
  expect(existsSync(DEMO_PAGE)).toBe(false);
});
