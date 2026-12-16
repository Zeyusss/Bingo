// The Stripe client options are shared by three services. Two things matter
// here: the pinned API version survives, and the host override that exists for
// the end-to-end stub can never apply to a live process.
import { readFileSync } from "fs";
import { join } from "path";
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
// The arithmetic has to be about the handler, not about one request, and the
// number of calls has to come from the code. A constant here passed for a month
// while the refund path made two calls, and it would pass again if a third were
// added to a webhook path: this counts the calls in the source instead, so a new
// one fails the check rather than quietly widening the window.
const root = join(__dirname, "../..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
// Counts the literal `await stripe.` in a slice. A provider call made inside a
// Promise.all, or hidden behind a helper that returns a promise, is invisible to
// this, so the counts below are a floor on the calls a path makes rather than a
// proof of all of them: keep provider calls awaited directly here and the count
// stays honest.
const awaitedStripeCalls = (src: string) => (src.match(/await stripe\./g) ?? []).length;

it("bounds the provider calls each path actually makes inside the window it must fit", () => {
  delete process.env.STRIPE_API_HOST;
  const options = stripeClientOptions();
  expect(options.timeout).toBe(STRIPE_TIMEOUT_MS);
  expect(options.maxNetworkRetries).toBe(STRIPE_MAX_RETRIES);
  const perCall = options.timeout * (options.maxNetworkRetries + 1);

  const refundSrc = read("apps/order-service/src/utils/processRefund.ts");
  const bodyStart = refundSrc.indexOf("const refundBody");
  const processStart = refundSrc.indexOf("export const processRefund");
  const repairStart = refundSrc.indexOf("export const refundAlreadyIssued");
  // Rows 1190/1196: the read itself lives in refundReadingAtProvider now, and
  // refundStateAtProvider is the same read flattened to the four string answers its other
  // callers ask for. The count below is about the provider calls the read makes, so it
  // measures the function that makes them.
  const stateStart = refundSrc.indexOf("export const refundReadingAtProvider");
  // Row 1281: the lost-chargeback close asks the provider what a dispute's own state is
  // before it records a loss, and that read lives here too, because this is where the
  // reads a person waits on live. It is a separate path with its own single call, so it is
  // counted on its own below rather than folded into the refund sweep's read: the close is
  // an admin action, not a webhook, and the read happens before its transaction opens.
  const disputeStart = refundSrc.indexOf("export const disputeStateAtProvider");
  // refundBody reads the intent; processRefund creates the refund with it.
  const bodyCalls = awaitedStripeCalls(refundSrc.slice(bodyStart, processStart));
  const processRefundCalls = awaitedStripeCalls(refundSrc.slice(processStart, repairStart)) + bodyCalls;
  const repairCalls = awaitedStripeCalls(refundSrc.slice(repairStart, stateStart)) + bodyCalls;
  // The state read is the sweep's second question, not a webhook path: it lists
  // refunds and nothing else.
  const stateCalls = awaitedStripeCalls(refundSrc.slice(stateStart, disputeStart));
  const disputeCalls = awaitedStripeCalls(refundSrc.slice(disputeStart));
  expect(processRefundCalls).toBe(2);
  // Two, not three: the repair block inside refundAlreadyIssued - one awaited refunds.create under a
  // key that carried the attempt count - is deleted (the check answers and never sends; the sweep's
  // own send is the retry). The call that is gone is exactly the one this guard was counting, and it
  // went because a send inside a question was the defect, not because the path got shorter by
  // accident. The intent retrieve in refundBody is the remaining call beside it.
  expect(repairCalls).toBe(2);
  expect(stateCalls).toBe(1);
  // One retrieve of one dispute, on the close's path. It is not part of any webhook
  // delivery: the close is an admin route, and it asks before its transaction opens, so no
  // transaction is held across a provider call.
  expect(disputeCalls).toBe(1);

  // What the webhook handler itself awaits: nothing. Every provider call a
  // delivery makes goes through processRefund above, which is why the ceiling is
  // two calls and not the handler's own count plus two.
  const webhookSrc = read("apps/order-service/src/controllers/order/orders.ts");
  const webhookBody = webhookSrc.slice(
    webhookSrc.indexOf("export const createOrder"),
    webhookSrc.indexOf("export const getSellerOrders"),
  );
  const webhookOwnCalls = awaitedStripeCalls(webhookBody);
  expect(webhookOwnCalls).toBe(0);

  // No webhook path makes three: the most is one refund, two calls, about 17s
  // inside the 20s window. Adding a provider call to the handler or to
  // processRefund changes the counts above and fails this check.
  const worstWebhookPath = Math.max(webhookOwnCalls, processRefundCalls);
  expect(worstWebhookPath).toBe(2);
  expect(worstWebhookPath * perCall).toBeLessThan(20_000);

  // The user-facing cancel is not a webhook: it awaits the refund and then the
  // recovery check, five calls, about 42s. That is the ceiling the e2e states,
  // and it is why the refund is moving off that response path.
  expect((processRefundCalls + repairCalls) * perCall).toBeLessThan(45_000);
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
