// The refusal this pins: a client that retries a 429 spends the allowance it was
// refused against. The case route's buyer bucket is thirty an hour keyed by the
// account (CASE_BUYER_LIMIT in apps/order-service/src/middleware/rateLimiter.ts), and
// the case page makes two reads per load (the order and the help request), so a load
// whose reads are refused cost four of the thirty - two reads, each sent twice - and
// the eighth load in the hour was the last one answered. Sent once, the same load
// costs two and the hour lasts fifteen.
//
// The bucket is modelled rather than mocked at the axios layer: the adapter counts every
// request the client sends and refuses past thirty, the way express-rate-limit does.
//
// One thing the model does not reproduce: the real route does send a Retry-After. Every
// limiter here sets standardHeaders and drops the legacy ones, and express-rate-limit
// sends the header whenever either is set - measured on the case route's own options
// (windowMs 3600000, max 2), the third request answered 429 with retry-after: 3600. So a
// client that waited would be answered an hour later, and the retry was late rather than
// futile. A headerless refusal is still the shape worth measuring here, because it is what
// every client that ignores the header faces, and the interceptor's backoff is about a
// second either way: the refusal is sent twice and both are refused.
const BUCKET = 30;

const bucket = () => {
  let hits = 0;
  const adapter = async (config: any) => {
    hits += 1;
    if (hits <= BUCKET) {
      return {
        data: { helpRequest: null },
        status: 200,
        statusText: "OK",
        headers: {},
        config,
      };
    }
    const error: any = new Error("Request failed with status code 429");
    error.isAxiosError = true;
    error.config = config;
    error.response = {
      data: { status: "error", message: "Too many case requests.", code: "rate_limited" },
      status: 429,
      statusText: "Too Many Requests",
      headers: {},
      config,
    };
    throw error;
  };
  return { adapter, hits: () => hits };
};

const loadInstance = () => {
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require("../../apps/user-ui/src/utils/axiosInstance").default;
};

const readHelpRequest = (instance: any) =>
  instance.get("/order/api/help-request/6b1b60fd636ad9ce5dca8f86");

it("a refused read is sent once, so the refusal costs one counted request", async () => {
  const instance = loadInstance();
  const requests = bucket();
  instance.defaults.adapter = requests.adapter;

  let reads = 0;
  let refused = false;
  while (!refused && reads < 100) {
    try {
      await readHelpRequest(instance);
      reads += 1;
    } catch {
      refused = true;
    }
  }

  // Thirty reads answered, and the read that was refused cost exactly one request.
  // With the retry the same run made thirty-two: the refused read was sent again, was
  // refused again, and the second send was another request against the same thirty.
  expect(reads).toBe(BUCKET);
  expect(refused).toBe(true);
  expect(requests.hits()).toBe(BUCKET + 1);
});
