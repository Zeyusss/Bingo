/**
 * @jest-environment jsdom
 */
// The two blog modals hold the body through the shared lock, not with their own writes.
//
// `packages/utils/body-scroll-lock.ts` counts the overlays holding the body and restores the value
// that was there when the last one releases; `tests/unit/body-scroll-lock.spec.tsx` is the case for
// the module itself. What was missing was adoption: the admin and seller blog pages each wrote
// `document.body.style.overflow = "auto"` on close, which is one of the values the page could have
// had rather than the one it had, so closing one of those modals released a lock another overlay was
// holding - and the module's counting never saw either page.
//
// This is an ABSENCE case over the two sources, in the same class the money-screen harness uses for
// what must never appear: it asserts that neither page assigns the body's overflow directly and that
// each one takes the lock from the module. A behavioural case here would have to mount two whole
// dashboard pages to observe a value the module's own spec already proves it computes; what can rot
// is the wiring, and the wiring is what this reads.

import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");

const PAGES = [
  "apps/admin-ui/src/app/dashboard/blog/page.tsx",
  "apps/seller-ui/src/app/(routes)/dashboard/blog/page.tsx",
];

const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

describe("a blog modal holds the body through the shared lock", () => {
  it.each(PAGES)("%s takes the lock and never writes the body itself", (page) => {
    const source = read(page);
    expect(source).toContain('from "@packages/utils/body-scroll-lock"');
    expect(source).toContain("lockBodyScroll(document.body)");
    // The defect, named: any direct assignment to the body's overflow in these files, in either
    // direction - "hidden" here and "auto" in a cleanup is how it read before.
    expect(source).not.toMatch(/document\.body\.style\.overflow\s*=/);
  });
});
