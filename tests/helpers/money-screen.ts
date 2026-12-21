// A money screen, mounted at the page level, and four ways to read what it says.
//
// WHY THIS EXISTS
//
// Every other test we have of a money screen asks the arithmetic or asks a component. Neither mounts
// the page. So a screen can be right in code and wrong in what it says - a word that describes a
// different state, a figure computed twice, an enum token printed raw - and the whole suite stays
// green. Tonight three of those were found by hand, on screens no test can reach through its route:
// both money apps guard at the layout, and there is no session to mint here.
//
// So this mounts the real page component in jsdom and asserts on what a person reads. The four stubs
// below are what a page needs before it renders at all: axios, a QueryClient, the toast library, and
// the step-up hook (an admin money page throws for a context it never gets if the hook is real).
//
// THE FOUR CLASSES, and the rule each one follows
//
//   MEANING   a word that tells one state from another. The only class where a literal string is the
//             contract, and every call carries a comment naming the defect it prevents. The friction
//             of editing that comment on a copy change is the point.
//   PRESENCE  a control or a sentence that must exist in a state, asserted by a stable fragment -
//             never a full sentence, which is where copy churn bites.
//   FIGURE    a number on screen equals a field on the fixture, formatted by the formatter the page
//             itself uses. Never a literal: "500.00 EGP" written by hand is a second source.
//   ABSENCE   one matcher for what must never appear in any state: a raw enum token, a padded value,
//             a blank cell. It cannot break on a copy change, because it asserts what is forbidden.
//
// WHAT IT CANNOT SEE, and every spec that uses it says so in its own words: layout, spacing,
// truncation, colour, focus order, whether a route guard lets anyone in, and anything about the
// server's real payload. It is a copy-and-figure instrument. A screen it covers still needs a browser
// pass before anyone claims it looks right.
//
// FIXTURES ARE CLAIMS. Each spec's fixture file names the endpoint that builds its payload, and where
// the server exposes the function that shapes it, the fixture is built by calling that function. A
// hand-typed shape is how a spec stays green against a payload the server never sends.

import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";

/* -------------------------------------------------------------------------------------------------
 * The four stubs.
 *
 * They are exported as objects rather than installed here: `jest.mock` has to be called at the top
 * level of the spec, so the spec's factory returns one of these. `require` inside a factory is the
 * one shape that works in every position the hoisting can put it in.
 * ---------------------------------------------------------------------------------------------- */

/** The axios instance every page in this repo imports. `serve()` puts a route table behind it. */
export const moneyAxios = {
  get: jest.fn(),
  post: jest.fn(),
  put: jest.fn(),
  patch: jest.fn(),
  delete: jest.fn(),
};

/** The toast library, as a page calls it. `dismiss` is here because the buyer's order page calls it. */
export const toastDouble = {
  success: jest.fn(),
  error: jest.fn(),
  loading: jest.fn(),
  dismiss: jest.fn(),
};

/**
 * The admin step-up hook, answered as if the operator had just entered a code.
 *
 * A money write on the admin side is wrapped in `withStepUp(stepUpPrompt, run)`, which posts a code
 * and re-runs the request. Here it runs the request once and never asks: a spec is about what the
 * screen says, and a dialog that needs a context nobody provided is the failure this stub removes.
 */
export const stepUpDouble = {
  ensure: jest.fn(async () => "123456"),
  prompt: jest.fn(async () => true),
  withStepUp: async <T,>(_prompt: unknown, run: () => Promise<T>): Promise<T> => run(),
};

/** `next/navigation`, with the route params the page reads. */
export const nextNavigation = (params: Record<string, string> = {}) => ({
  useParams: () => params,
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), refresh: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
});

/** `next/link`, as an anchor. */
export const nextLink = ({ href, children, ...rest }: any) =>
  React.createElement("a", { href: typeof href === "string" ? href : "#", ...rest }, children);

/* -------------------------------------------------------------------------------------------------
 * The route table.
 * ---------------------------------------------------------------------------------------------- */

export type MoneyRoute = {
  /** The path the page fetches, exactly as the product writes it. A regex when an id is in the way. */
  path: string | RegExp;
  method?: "get" | "post" | "put" | "patch" | "delete";
  /** The response body, or a function of the call so a re-read can answer differently. */
  body?: unknown | (() => unknown);
  /** An HTTP status to answer with, so the page's own failure arms are reachable. */
  status?: number;
};

const matches = (path: string | RegExp, url: string): boolean =>
  typeof path === "string" ? url.includes(path) : path.test(url);

/**
 * Put a route table behind the axios stub.
 *
 * A URL with no route throws rather than answering `{}`. A page that reads a field off an empty body
 * prints `undefined`, and a fixture that silently answers the wrong request is the second failure
 * mode this harness would otherwise invite - so the miss is a red that names the URL.
 */
export const serve = (routes: MoneyRoute[]): void => {
  const answer =
    (method: string) =>
    async (url: string): Promise<{ data: unknown }> => {
      const route = routes.find(
        (candidate) => (candidate.method ?? "get") === method && matches(candidate.path, String(url)),
      );
      if (!route) {
        throw new Error(`money-screen: no route for ${method.toUpperCase()} ${String(url)}`);
      }
      if (route.status !== undefined) {
        throw Object.assign(new Error(`money-screen: ${route.status} from ${String(url)}`), {
          response: { status: route.status, data: typeof route.body === "function" ? (route.body as () => unknown)() : route.body },
        });
      }
      return { data: typeof route.body === "function" ? (route.body as () => unknown)() : route.body };
    };

  moneyAxios.get.mockImplementation(answer("get"));
  moneyAxios.post.mockImplementation(answer("post"));
  moneyAxios.put.mockImplementation(answer("put"));
  moneyAxios.patch.mockImplementation(answer("patch"));
  moneyAxios.delete.mockImplementation(answer("delete"));
};

/* -------------------------------------------------------------------------------------------------
 * Mount, and the teardown that goes with it.
 * ---------------------------------------------------------------------------------------------- */

/**
 * Mount a page component the way the app mounts it: inside a query client.
 *
 * None of the money pages read a query today - they fetch in an effect - but a page that later does
 * would throw for the provider rather than fail an assertion about its words, and that is the wrong
 * red. The client never retries: a spec that waits on a retry is a spec that waits.
 */
export const mountMoneyScreen = (page: React.ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(React.createElement(QueryClientProvider, { client }, page));
};

/** What every spec's `afterEach` calls: unmount, and forget the last test's routes and calls. */
export const resetMoneyScreen = (): void => {
  cleanup();
  moneyAxios.get.mockReset();
  moneyAxios.post.mockReset();
  moneyAxios.put.mockReset();
  moneyAxios.patch.mockReset();
  moneyAxios.delete.mockReset();
  toastDouble.success.mockReset();
  toastDouble.error.mockReset();
  toastDouble.loading.mockReset();
  toastDouble.dismiss.mockReset();
  stepUpDouble.ensure.mockClear();
  stepUpDouble.prompt.mockClear();
};

/* -------------------------------------------------------------------------------------------------
 * Reading the screen.
 * ---------------------------------------------------------------------------------------------- */

/** Everything a person can read on the page, with the markup's whitespace flattened to one space. */
export const text = (): string => (document.body.textContent ?? "").replace(/\s+/g, " ").trim();

/**
 * The value under a definition-list label, as the admin consoles print theirs.
 *
 * Read from the markup rather than by searching the whole page for the value: a figure that appears
 * twice is exactly what several of these screens have been wrong about, and a spec that finds either
 * copy proves nothing about the cell it was meant to read.
 */
export const definitionCell = (label: string): string => {
  const term = Array.from(document.querySelectorAll("dt")).find(
    (node) => (node.textContent ?? "").trim() === label,
  );
  const value = term?.parentElement?.querySelector("dd");
  return (value?.textContent ?? "").replace(/\s+/g, " ").trim();
};

/* -------------------------------------------------------------------------------------------------
 * The four classes.
 * ---------------------------------------------------------------------------------------------- */

/**
 * MEANING: the word this state prints, and the word it must not print.
 *
 * The second half is what makes the class worth its friction. A word that distinguishes two states
 * is only a contract if the other state's word is excluded on the same screen: "Refund owed" beside
 * a figure a buyer can act on means nothing if "Refunded" is also on the page.
 *
 * Every call carries a comment naming the defect it prevents. A copy change that moves the word
 * edits that comment or says why the meaning did not move.
 */
export const MEANING = (says: string, notSays?: string): void => {
  expect(text()).toContain(says);
  if (notSays !== undefined) expect(text()).not.toContain(notSays);
};

/** PRESENCE: a control or a sentence exists in this state, asserted by a stable fragment. */
export const PRESENCE = (fragment: string): void => {
  expect(text()).toContain(fragment);
};

/**
 * FIGURE: the number on screen is a field on the fixture, formatted the way the page formats it.
 *
 * The formatter is passed in rather than imported here on purpose: the page's own formatter is what
 * the figure must agree with, and a shared copy in this helper would be the second source the class
 * exists to remove. A literal like "500.00 EGP" cannot be passed - the argument is a number in minor
 * units and a function.
 */
export const FIGURE = (minor: number | null | undefined, format: (minor: number) => string): void => {
  if (minor === null || minor === undefined) {
    throw new Error("money-screen: FIGURE needs a field from the fixture, not null or undefined");
  }
  expect(text()).toContain(format(minor));
};

/**
 * ABSENCE: what no state on a money screen may ever print.
 *
 * Three failures, one matcher, and it cannot break on a copy change because it names nothing the
 * copy says:
 *
 *   1. a raw enum token - `manual_pending`, `partly_refunded` - which is the server's word reaching a
 *      person who was promised a sentence. Underscores are the tell: no copy in this product has one.
 *   2. a padded value - a cell whose text is not its own trimmed text, which is what a status with
 *      whitespace around it looks like once a screen prints it unread. This is the padded-value
 *      family, and it is the one that took away an operator's only way to record a hand payout.
 *   3. a blank state - `undefined`, `NaN`, `null`, an object printed as `[object Object]`, or an empty
 *      value cell. A page reading a field the payload stopped sending prints one of these.
 */
export const ABSENCE = (): void => {
  const page = text();
  expect(page).not.toMatch(/\b[a-z][a-z0-9]*(_[a-z0-9]+)+\b/);
  // The padded-value check is scoped to the values a spec reads - the `dd` of every definition cell
  // on the page - rather than to every text node in the body. Walking the whole page cannot tell
  // padding from spacing: a page that prints "Order" followed by a space before its next element
  // produces a leaf "Order ", and that space is what separates two words on screen, not a value
  // somebody forgot to trim. A `dd` is a value by construction, so inside one the rule is exact -
  // no leading space, no trailing space, and no run of two, because a cell reading "manual  pending"
  // is the shape this check exists for.
  for (const cell of Array.from(document.querySelectorAll("dd"))) {
    const raw = cell.textContent ?? "";
    expect(raw).toBe(raw.trim());
    expect(raw).not.toMatch(/\s{2,}/);
  }
  for (const forbidden of ["undefined", "NaN", "null", "[object Object]"]) {
    expect(page).not.toContain(forbidden);
  }
  for (const cell of Array.from(document.querySelectorAll("dd"))) {
    expect((cell.textContent ?? "").trim()).not.toBe("");
  }
};


/* -------------------------------------------------------------------------------------------------
 * The matrix.
 * ---------------------------------------------------------------------------------------------- */

/**
 * Every state the product exports has a fixture, and the list comes from the product.
 *
 * The argument order is the rule: the states are read off the product's own exported map, so a status
 * added there without a fixture reds here and the fix is a fixture, not a copied list in the spec.
 * The reverse is allowed on purpose - a spec may carry a fixture for a shape the state map does not
 * describe, such as a row with no case at all - so an extra key is not a failure.
 */
export const expectMatrixCovers = (
  productStates: readonly string[],
  fixtures: Record<string, unknown>,
): void => {
  const missing = productStates.filter((state) => !(state in fixtures));
  expect({ statesWithoutAFixture: missing }).toEqual({ statesWithoutAFixture: [] });
};
