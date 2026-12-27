/**
 * @jest-environment jsdom
 */
// One lock, restored rather than cleared - and two locks, which is the case that matters.
//
// Four components used to write `document.body.style.overflow` themselves and three cleared it to
// "unset", a value nobody had set. A single lock passes under either scheme, so the case that
// proves the fix is two: a page that had set its own overflow, a lock taken over it, a second lock
// taken over that, and both released - in either order - must leave the page exactly as it was.
import fs from "fs";
import path from "path";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { lockBodyScroll, resetBodyScrollLocksForTests } from "../../packages/utils/body-scroll-lock";
import CategoryFilterButton from "../../apps/user-ui/src/shared/components/filters/CategoryFilterButton";
import { Modal } from "../../packages/ui/modal";
import SearchFiltersModal from "../../apps/user-ui/src/shared/components/search/SearchFiltersModal";

// The sheet loads its facets through this on open. Mocked so the case is about the lock and not an
// XHR that lands after the test has finished.
jest.mock("../../apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: jest.fn().mockResolvedValue({
      data: { filters: { categories: [], brands: [], priceRange: { min: 0, max: 1000, average: 50 }, tags: [], sortOptions: [] } },
    }),
  },
}));

afterEach(() => {
  cleanup();
  resetBodyScrollLocksForTests();
  document.body.style.overflow = "";
});

it("puts back what the page had, not a value of its own", () => {
  document.body.style.overflow = "scroll";
  const release = lockBodyScroll(document.body);
  expect(document.body.style.overflow).toBe("hidden");

  release();
  expect(document.body.style.overflow).toBe("scroll");
});

it("keeps the page locked while a second lock is open, and restores it after both", () => {
  document.body.style.overflow = "scroll";
  const releaseFirst = lockBodyScroll(document.body);
  const releaseSecond = lockBodyScroll(document.body);

  // The first overlay closes while the second is still open: the page must stay locked.
  releaseFirst();
  expect(document.body.style.overflow).toBe("hidden");

  releaseSecond();
  expect(document.body.style.overflow).toBe("scroll");
});

it("restores the page when the locks are released in the other order", () => {
  // Unmount order is not the order they were taken in, which is the shape a router produces.
  document.body.style.overflow = "scroll";
  const releaseFirst = lockBodyScroll(document.body);
  const releaseSecond = lockBodyScroll(document.body);

  releaseSecond();
  expect(document.body.style.overflow).toBe("hidden");

  releaseFirst();
  expect(document.body.style.overflow).toBe("scroll");
});

it("holds two elements separately, so releasing one gives back that element and leaves the other", () => {
  // The drawer locks the body and a dashboard's own scrollport. A single count for the whole
  // document restores one of them and strands the other, so what is asserted here is the value each
  // element is given back - not that the other one is still locked, which a single counter with an
  // early return would also satisfy.
  const body = { style: { overflow: "scroll" } };
  const scrollport = { style: { overflow: "" } };
  const releaseBody = lockBodyScroll(body);
  const releaseScrollport = lockBodyScroll(scrollport);
  expect([body.style.overflow, scrollport.style.overflow]).toEqual(["hidden", "hidden"]);

  releaseBody();
  expect(body.style.overflow).toBe("scroll");
  expect(scrollport.style.overflow).toBe("hidden");

  releaseScrollport();
  expect(scrollport.style.overflow).toBe("");
  expect(body.style.overflow).toBe("scroll");
});

it("gives both elements back when the two releases come in the other order", () => {
  const body = { style: { overflow: "scroll" } };
  const scrollport = { style: { overflow: "" } };
  const releaseBody = lockBodyScroll(body);
  const releaseScrollport = lockBodyScroll(scrollport);

  releaseScrollport();
  expect(scrollport.style.overflow).toBe("");
  expect(body.style.overflow).toBe("hidden");

  releaseBody();
  expect(body.style.overflow).toBe("scroll");
  expect(scrollport.style.overflow).toBe("");
});

it("counts a release once, so a close handler and an unmount cleanup cannot unlock twice", () => {
  document.body.style.overflow = "scroll";
  const release = lockBodyScroll(document.body);
  const second = lockBodyScroll(document.body);

  release();
  release();
  expect(document.body.style.overflow).toBe("hidden");

  second();
  expect(document.body.style.overflow).toBe("scroll");
});

it("is what the filter button uses, so a page's own overflow survives it opening and closing", () => {
  document.body.style.overflow = "scroll";
  render(
    <CategoryFilterButton
      categories={["Cairo Crafts", "Nile Goods"]}
      selectedCategory=""
      onCategoryChange={() => {}}
    />,
  );

  // The trigger is icon-only, so it has no accessible name; it is the only button until the sheet
  // opens.
  const trigger = screen.getByRole("button");
  fireEvent.click(trigger);
  expect(document.body.style.overflow).toBe("hidden");

  // Closing is the cleanup of the effect that took the lock - the same path an unmount takes. With
  // the old code this set "unset", which is neither what the page had nor what any lock put there.
  cleanup();
  expect(document.body.style.overflow).toBe("scroll");
});

it("takes a target rather than the document, so a server render locks nothing and does not throw", () => {
  // The element is a parameter because this module must compile where there is no DOM lib: every
  // service's tsconfig includes packages/**. A missing target is the server render and the
  // unattached ref, and both have to be a no-op release rather than a throw.
  document.body.style.overflow = "scroll";
  const release = lockBodyScroll(null);
  expect(typeof release).toBe("function");
  release();
  expect(document.body.style.overflow).toBe("scroll");
});

it("holds the lock through the ui package's modal, and gives the page back when it closes", () => {
  // The fourth writer. It set `hidden` on open and `unset` on cleanup - a value nobody had set -
  // and it did that even when it had never taken the lock, so a closed modal's effect could unlock
  // the page under a sheet that was still open.
  document.body.style.overflow = "scroll";
  const { rerender } = render(<Modal isOpen onClose={() => {}}>panel</Modal>);
  expect(document.body.style.overflow).toBe("hidden");

  rerender(<Modal isOpen={false} onClose={() => {}}>panel</Modal>);
  expect(document.body.style.overflow).toBe("scroll");
});

it("does not unlock the page when a modal closes over an overlay that still holds the lock", () => {
  document.body.style.overflow = "scroll";
  const releaseSheet = lockBodyScroll(document.body);
  expect(document.body.style.overflow).toBe("hidden");

  // A modal that was never open, and then one that opens and closes over the sheet: the page stays
  // locked for the sheet, which is the state two overlays put it in.
  const { rerender } = render(<Modal isOpen={false} onClose={() => {}}>panel</Modal>);
  expect(document.body.style.overflow).toBe("hidden");
  rerender(<Modal isOpen onClose={() => {}}>panel</Modal>);
  rerender(<Modal isOpen={false} onClose={() => {}}>panel</Modal>);
  expect(document.body.style.overflow).toBe("hidden");

  releaseSheet();
  expect(document.body.style.overflow).toBe("scroll");
});

it("locks the page for the filters sheet and gives it back when the sheet closes", () => {
  // The second hand-rolled writer: it saved whatever overflow it found and wrote it back, so a
  // second overlay opening or closing under it put back a value that was already stale.
  document.body.style.overflow = "scroll";
  const props = {
    onClose: () => {},
    filters: {},
    onFiltersChange: () => {},
    onApplyFilters: () => {},
    activeCount: 0,
  };
  // Another overlay is already open when the sheet opens, and that one closes first. The sheet's old
  // code wrote back the value it had saved at open, so it unlocked the page on behalf of a lock it
  // did not hold; the sheet's own close then locked it again, and it never came off.
  const releaseOuter = lockBodyScroll(document.body);
  const { rerender } = render(<SearchFiltersModal isOpen {...props} />);
  expect(document.body.style.overflow).toBe("hidden");

  releaseOuter();
  expect(document.body.style.overflow).toBe("hidden");

  rerender(<SearchFiltersModal isOpen={false} {...props} />);
  expect(document.body.style.overflow).toBe("scroll");
});

it("leaves no writer of the body's overflow outside the module that owns it", () => {
  // What this is: a text read over apps/ and packages/ that skips the module owning the lock, and
  // asserts the only file assigning an element's overflow is that module. A writer that bypasses the
  // count passes every behavioural case above until it closes over an open overlay, which is how the
  // drawer was found, so the tree is read rather than a component driven.
  //
  // What it is not: a total of callers. A number here would go stale the next time a component takes
  // the lock, so it asserts a floor and a relationship instead - at least one caller, and every
  // caller naming the module it calls. A walk that finds no caller is a broken traversal, not a clean
  // tree, and that is the direction a census has to fail in.
  const offenders: string[] = [];
  const callers: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".next" || entry.name === "dist") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(ts|tsx|js|jsx)$/.test(entry.name)) continue;
      const source = fs.readFileSync(full, "utf8");
      const relative = path.relative(path.join(__dirname, "../.."), full);
      // Any assignment to an element's overflow, not the `document.body.style.overflow` spelling:
      // the nav drawer held the body through a variable taken from an array, so the narrow pattern
      // read as clean while a fifth writer sat in the tree.
      if (/\.style\.overflow\s*=/.test(source) && !full.endsWith("body-scroll-lock.ts")) {
        offenders.push(relative);
      }
      if (/lockBodyScroll\(/.test(source) && !full.endsWith("body-scroll-lock.ts")) {
        // A caller that does not name the module is calling something else of the same name.
        if (!/body-scroll-lock/.test(source)) offenders.push(`${relative} calls the lock without importing it`);
        else callers.push(relative);
      }
    }
  };
  for (const root of ["apps", "packages"]) walk(path.join(__dirname, "../..", root));
  expect({ offenders, hasCallers: callers.length > 0 }).toEqual({ offenders: [], hasCallers: true });
});
