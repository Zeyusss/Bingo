/**
 * @jest-environment jsdom
 */
// One lock, restored rather than cleared - and two locks, which is the case that matters.
//
// Four components used to write `document.body.style.overflow` themselves and three cleared it to
// "unset", a value nobody had set. A single lock passes under either scheme, so the case that
// proves the fix is two: a page that had set its own overflow, a lock taken over it, a second lock
// taken over that, and both released - in either order - must leave the page exactly as it was.
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { lockBodyScroll, resetBodyScrollLocksForTests } from "../../packages/utils/body-scroll-lock";
import CategoryFilterButton from "../../apps/user-ui/src/shared/components/filters/CategoryFilterButton";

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
