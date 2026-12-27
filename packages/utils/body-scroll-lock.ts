/**
 * Lock the page behind an overlay, and give back exactly what was there.
 *
 * Four components wrote `document.body.style.overflow` themselves, and three of them cleared it to
 * "unset" - a value nobody had set. That reads correctly today only because the computed overflow of
 * the body is visible and the page scrolls anyway, which is a coincidence of the current set of
 * writers rather than a property of any of them. Two locks open at once, or a page that legitimately
 * sets its own overflow, and a clear wins over a restore depending on which effect cleans up first.
 *
 * The lock is counted rather than stored per call, because two overlays can be open together - a
 * cart over a filter sheet - and each one unmounting must not unlock the page under the other. The
 * first lock on an element records what was there; the last release puts it back. A release is
 * idempotent, so a component that calls it twice (a close handler and an unmount cleanup) cannot
 * decrement twice.
 *
 * The count is per element, not per document. The drawer locks two scrollers at once - the body and
 * a dashboard's own scrollport - and a single global count cannot hold two elements: the first lock
 * would record one of them and the last release would restore only that one, leaving the other
 * locked, or unlocking it early. Per element, each is held and given back on its own, and an
 * element nothing else has locked is unlocked by its own last release.
 *
 * The element is a parameter rather than `document.body` read in here, so this module names no DOM
 * global and compiles in a project with no DOM lib. Every service's tsconfig includes
 * `packages/**`, so a `document` in here is four `TS2584` errors in eleven backends that do not
 * render a page at all - and the fix for that belongs in the module, not in eleven exclude lists.
 */
export type ScrollLockTarget = { style: { overflow: string } };

/** What one element holds: how many locks are open on it, and the value it had before the first. */
type Held = { locks: number; original: string };

const held = new Map<ScrollLockTarget, Held>();

/**
 * Lock the element's scroll - the body, in every caller today. Returns the release; call it on
 * close or unmount. A missing target (a server render, a ref that has not attached yet) is a no-op
 * release rather than a throw.
 */
export const lockBodyScroll = (target: ScrollLockTarget | null | undefined): (() => void) => {
  if (!target) return () => {};
  const entry = held.get(target);
  if (entry) {
    entry.locks += 1;
  } else {
    held.set(target, { locks: 1, original: target.style.overflow });
    target.style.overflow = "hidden";
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = held.get(target);
    if (!current) return;
    current.locks -= 1;
    if (current.locks > 0) return;
    // What was there before this element's first lock - an empty string when nothing had set it,
    // which is the browser's own default rather than a value this code invents.
    held.delete(target);
    target.style.overflow = current.original;
  };
};

/**
 * Test support: put the counter back to zero between cases.
 *
 * The count is module state, so a case that fails between taking a lock and releasing it would
 * otherwise leak into the next one. Nothing in the app calls this.
 */
export const resetBodyScrollLocksForTests = (): void => {
  held.clear();
};
