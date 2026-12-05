// The Stripe client options are shared by three services. Two things matter
// here: the pinned API version survives, and the host override that exists for
// the end-to-end stub can never apply to a live process.
import { STRIPE_MAX_RETRIES, STRIPE_TIMEOUT_MS, stripeClientOptions } from "../../packages/libs/stripe/client";
import { STRIPE_API_VERSION } from "../../packages/libs/stripe/api-version";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

it("uses the real API and the pinned version when no host is set", () => {
  delete process.env.STRIPE_API_HOST;
  delete process.env.STRIPE_API_PORT;
  delete process.env.STRIPE_API_PROTOCOL;
  const options = stripeClientOptions();
  expect(options).toMatchObject({ apiVersion: STRIPE_API_VERSION });
  expect("host" in options).toBe(false);
});

it("points at the stub when a host, port and protocol are set in a test process", () => {
  process.env.STRIPE_API_HOST = "127.0.0.1";
  process.env.STRIPE_API_PORT = "12111";
  process.env.STRIPE_API_PROTOCOL = "http";
  process.env.NODE_ENV = "test";
  const options = stripeClientOptions();
  expect(options).toMatchObject({
    apiVersion: STRIPE_API_VERSION,
    host: "127.0.0.1",
    port: 12111,
    protocol: "http",
  });
});

it("also allows the override in development", () => {
  process.env.STRIPE_API_HOST = "127.0.0.1";
  process.env.STRIPE_API_PORT = "12111";
  process.env.STRIPE_API_PROTOCOL = "http";
  process.env.NODE_ENV = "development";
  expect(stripeClientOptions()).toMatchObject({ host: "127.0.0.1", protocol: "http" });
});

it("refuses the override unless NODE_ENV says this is not a live process", () => {
  process.env.STRIPE_API_HOST = "127.0.0.1";
  process.env.STRIPE_API_PORT = "12111";
  process.env.STRIPE_API_PROTOCOL = "http";
  for (const env of ["production", "staging", "prod", undefined]) {
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
    expect(() => stripeClientOptions()).toThrow(/STRIPE_API_HOST is set while NODE_ENV is/);
  }
});

it("still uses the real API in production when no host is set", () => {
  delete process.env.STRIPE_API_HOST;
  process.env.NODE_ENV = "production";
  expect(stripeClientOptions()).toMatchObject({ apiVersion: STRIPE_API_VERSION, timeout: STRIPE_TIMEOUT_MS });
});

it("still uses the real API with NODE_ENV unset and no host", () => {
  delete process.env.STRIPE_API_HOST;
  delete process.env.NODE_ENV;
  expect(stripeClientOptions()).toMatchObject({ apiVersion: STRIPE_API_VERSION, timeout: STRIPE_TIMEOUT_MS });
});

// The default is 80 seconds and two retries. Anything a webhook awaits has to
// finish inside Stripe's own ~20 second window, or the retry Stripe sends races
// the delivery that is still running.
//
// The arithmetic has to be about the handler, not about one request: the refund
// path reads the intent and then creates the refund, two calls, and each of them
// can spend the single retry. Bounding one call's arithmetic at 17 seconds left
// the handler at 23.5 seconds measured, which is why this check counts both.
it("bounds a handler that makes two provider calls inside a webhook's budget", () => {
  delete process.env.STRIPE_API_HOST;
  const options = stripeClientOptions();
  expect(options.timeout).toBe(STRIPE_TIMEOUT_MS);
  expect(options.maxNetworkRetries).toBe(STRIPE_MAX_RETRIES);
  const perCall = options.timeout * (options.maxNetworkRetries + 1);
  const twoCalls = perCall * 2;
  expect(twoCalls).toBeLessThan(20_000);
});

it("keeps the bound when the client is pointed at the stub", () => {
  process.env.STRIPE_API_HOST = "127.0.0.1";
  process.env.STRIPE_API_PORT = "12111";
  process.env.STRIPE_API_PROTOCOL = "http";
  process.env.NODE_ENV = "test";
  const options = stripeClientOptions();
  expect(options.timeout).toBe(STRIPE_TIMEOUT_MS);
  expect(options.maxNetworkRetries).toBe(STRIPE_MAX_RETRIES);
});
