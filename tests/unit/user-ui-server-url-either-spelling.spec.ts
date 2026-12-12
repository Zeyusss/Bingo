/** @jest-environment jsdom */
// A build of user-ui that sets only the other app's env spelling.
//
// This client has always read NEXT_PUBLIC_SERVER_URL; admin-ui reads
// NEXT_PUBLIC_SERVER_URI. A user-ui build that set only SERVER_URI got baseURL
// undefined, every request through the instance stayed relative, the product page
// threw ERR_INVALID_URL and nothing on it rendered, which read as a product-page
// defect and cost two builds to chase. So this client accepts both names, this
// app's first, and these cases are that precedence: either name alone sets
// baseURL, and with both set the first one wins.
//
// They say nothing about the pages that build a URL from the raw name themselves
// (login, signup, forgot-password, the slider, analytics). Those still read
// SERVER_URL only, and covering them is its own cut.
//
// The module reads process.env as it loads, which is what a Next build does with
// NEXT_PUBLIC_* names, so each case sets the environment and then loads the
// module fresh. Asserting the baseURL the instance ends up with is the assertion
// that matters: a case that only checked the env names would pass with the
// fallback deleted from the file.
jest.mock("react-hot-toast", () => ({
  toast: { error: jest.fn(), loading: jest.fn(), dismiss: jest.fn() },
}));
jest.mock("../../apps/user-ui/src/utils/redirect", () => ({
  runRedirectToLogin: jest.fn(),
}));
jest.mock("../../apps/user-ui/src/store", () => ({
  useStore: { getState: () => ({ clearSessionData: jest.fn() }) },
}));

const NAMES = ["NEXT_PUBLIC_SERVER_URL", "NEXT_PUBLIC_SERVER_URI"] as const;

// The module as a build with exactly these names set would see it.
const load = (env: Partial<Record<(typeof NAMES)[number], string>>) => {
  jest.resetModules();
  for (const name of NAMES) {
    const value = env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return require("../../apps/user-ui/src/utils/axiosInstance").default;
};

const baseUrlWith = (env: Partial<Record<(typeof NAMES)[number], string>>) =>
  load(env).defaults.baseURL;

afterEach(() => {
  for (const name of NAMES) delete process.env[name];
  jest.resetModules();
});

it("a build that sets only SERVER_URL gets it", () => {
  expect(baseUrlWith({ NEXT_PUBLIC_SERVER_URL: "https://storefront.test" })).toBe(
    "https://storefront.test",
  );
});

it("a build that sets only SERVER_URI gets it", () => {
  expect(baseUrlWith({ NEXT_PUBLIC_SERVER_URI: "https://admin-spelling.test" })).toBe(
    "https://admin-spelling.test",
  );
});

it("a build that sets both takes the first", () => {
  expect(
    baseUrlWith({
      NEXT_PUBLIC_SERVER_URL: "https://this-app.test",
      NEXT_PUBLIC_SERVER_URI: "https://the-other-spelling.test",
    }),
  ).toBe("https://this-app.test");
});

it("a build that sets neither leaves it unset rather than guessing a host", () => {
  expect(baseUrlWith({})).toBeUndefined();
});
