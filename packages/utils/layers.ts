/**
 * The layer ladder: one ordered set of names for every surface that stacks.
 *
 * The tree had six `z-[9999]` sites and fifty-odd `z-50` ones, which meant two surfaces that had to
 * be above one another were ordered by whichever number somebody typed - and the toast lost to the
 * mobile drawer's tab strip by render order at the same 9999, so a failure notice covered 23 of the
 * strip's 38 pixels while the buyer was reading it.
 *
 * These are numbers rather than Tailwind classes on purpose. Tailwind's JIT reads literal class
 * strings at build time, so a value that lives here would have to be written a second time in three
 * `tailwind.config.js` files to become a class - which is the duplication this module exists to
 * remove. The named token is still the name a site uses: `style={{ zIndex: LAYER.toast }}`.
 *
 * Not every `z-50` in the tree is in here. Most pair a backdrop with its panel in one element, and
 * renaming them blind is how a modal's scrim ends up above the drawer that opened it. A surface joins
 * the ladder when something has to open above it.
 */
export const LAYER = {
  /** Page content. The floor. */
  content: 0,
  /** Sticky headings and table headers inside a page. */
  sticky: 10,
  /** Dropdowns, menus and tooltips anchored to a control in the page. */
  popover: 20,
  /**
   * A scrim that must let the app's own bars stay live above it.
   *
   * The side cart's scrim is this rung: while the cart is open the menu button has to keep working, so
   * the scrim that dims the page cannot also cover the chrome. It sits above page content and popovers
   * and below chrome; the cart's panel then sits above chrome at `sheet`.
   */
  scrim: 25,
  /** Sticky application chrome: the header, the bottom tab bar, a sticky sidebar. */
  chrome: 30,
  /**
   * A sheet: an overlay that must sit above the app's own bars and below a modal scrim.
   *
   * The side cart is the surface this rung exists for. At popover it goes under the header and the
   * bottom bar - on a phone the header paints across the cart's title and its close control - and at
   * the drawer rung it is the drawer it has to give way to. Both are true at once: with the cart open
   * the menu button has to stay usable so the drawer can open over it, and then the drawer's scrim
   * has to cover the cart. One rung between chrome and backdrop is what holds both.
   */
  sheet: 35,
  /** The scrim under a drawer or a modal. Always below the panel it belongs to. */
  backdrop: 40,
  /** A drawer: the mobile menu, the filters sheet. */
  drawer: 50,
  /** A modal dialog: above a drawer, because a drawer can open one. */
  modal: 60,
  /**
   * A prompt that answers a refusal, and must be readable over whatever asked for it.
   *
   * The re-authentication prompt is opened from the axios interceptor when a money route answers
   * 403 REAUTH_REQUIRED, so it arrives while whatever screen the seller was using is still open -
   * a settings modal, an upload, a discount code. It is also mounted at the app root, before the
   * page, so at `modal` it ties with the modal that triggered it and loses on DOM order. A prompt
   * nobody can see is a worse defect than a number somebody typed, which is why this rung exists
   * rather than the prompt reusing `modal`: the tie is the mechanism this module removes, and it
   * would be strange to keep one here.
   */
  prompt: 65,
  /** A toast. Above every panel, so a failure is never covered by the surface that caused it. */
  toast: 70,
  /** A tooltip. The top, because it is transient and must be readable wherever it lands. */
  tooltip: 80,
} as const;

export type LayerName = keyof typeof LAYER;

/** The ladder in order, for the case that asserts it stays a ladder. */
export const LAYER_ORDER = [
  "content",
  "sticky",
  "popover",
  "scrim",
  "chrome",
  "sheet",
  "backdrop",
  "drawer",
  "modal",
  "prompt",
  "toast",
  "tooltip",
] as const satisfies readonly LayerName[];

/** Where the toaster sits below the mobile header, in px. Measured at 390. */
export const TOAST_TOP_BASE = 76;
/** The mobile drawer's tab strip height, in px. Measured at 390 with the drawer open. */
export const DRAWER_TAB_STRIP = 38;
/** The gap the toaster keeps from whatever it sits under, in px. */
export const LAYER_GAP = 8;

/**
 * The toaster's top edge.
 *
 * With the drawer closed it is the header's height. With the drawer open the tab strip occupies the
 * next 38 pixels under the header, so the toast starts below the strip plus the gap - 76 + 38 + 8 -
 * rather than 76, which put its top edge 23 pixels into the strip. The toast keeps its layer either
 * way; this is geometry, not stacking.
 */
export const toastTopInset = (drawerOpen: boolean): number =>
  drawerOpen ? TOAST_TOP_BASE + DRAWER_TAB_STRIP + LAYER_GAP : TOAST_TOP_BASE;

// Whether the mobile drawer is open, as a store rather than a prop: the toaster is rendered by a
// provider above the header, and threading a boolean through it would make every page in the app
// depend on the drawer. `useSyncExternalStore` in the provider, `setDrawerOpen` in the drawer.
let drawerOpen = false;
const drawerListeners = new Set<() => void>();

export const setDrawerOpen = (open: boolean): void => {
  if (drawerOpen === open) return;
  drawerOpen = open;
  drawerListeners.forEach((listener) => listener());
};

export const isDrawerOpen = (): boolean => drawerOpen;

export const subscribeDrawerOpen = (listener: () => void): (() => void) => {
  drawerListeners.add(listener);
  return () => {
    drawerListeners.delete(listener);
  };
};
