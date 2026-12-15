// A rule that says "never retry a write" is only worth having if it fails the day
// someone widens it. These cases are the rule, and the last test pins that both
// consoles use this one predicate instead of each keeping its own copy.
import fs from "fs";
import path from "path";
import { canRetryMethod, isRetryableRequest, mayRetryQuery } from "@packages/utils/http/retry-policy";

const status = (code: number) => ({ response: { status: code } });
const noResponse = () => new Error("socket hang up");

describe("a retry is only ever safe for a read", () => {
  const cases: Array<[string, string, any, boolean]> = [
    ["GET 500", "GET", status(500), true],
    ["HEAD 503", "HEAD", status(503), true],
    // A refusal is not retryable, for a read or a write: the bucket behind it is a
    // fixed window, so a second send inside the window is refused again and spends
    // another of the allowance. tests/unit/case-read-429-budget.spec.ts measures what
    // the retry cost on the case route's buyer bucket.
    ["GET 429", "GET", status(429), false],
    ["GET 408", "GET", status(408), true],
    ["GET with no response at all", "GET", noResponse(), true],
    ["POST 500", "POST", status(500), false],
    ["POST 429", "POST", status(429), false],
    ["PUT 504", "PUT", status(504), false],
    ["PATCH with no response at all", "PATCH", noResponse(), false],
    ["DELETE 503", "DELETE", status(503), false],
  ];

  it.each(cases)("%s", (_name, method, error, expected) => {
    expect(isRetryableRequest(error, { method })).toBe(expected);
  });

  it("treats a request with no method as a read, the way the managers always have", () => {
    expect(canRetryMethod({})).toBe(true);
    expect(canRetryMethod(undefined)).toBe(true);
  });
});

describe("both consoles use the one predicate", () => {
  // The consoles carry their own retry loops, so a local 5xx test in one of them
  // would be a second copy of the rule. The buyer app's interceptor has no retry
  // loop of its own beyond the 429 branch, and it does test a 5xx to choose a
  // toast, so only the local-definition check applies there.
  const clients: Array<{ file: string; keepsOwnRetryLoop: boolean }> = [
    { file: "apps/admin-ui/src/utils/requestManager.ts", keepsOwnRetryLoop: true },
    { file: "apps/seller-ui/src/utils/requestManager.ts", keepsOwnRetryLoop: true },
    { file: "apps/user-ui/src/utils/axiosInstance.ts", keepsOwnRetryLoop: false },
  ];

  it.each(clients)("$file uses the shared rule and keeps no copy of it", ({ file, keepsOwnRetryLoop }) => {
    const source = fs.readFileSync(path.join(__dirname, "../..", file), "utf8");
    expect(source).toContain('from "@packages/utils/http/retry-policy"');
    // A local definition would be the drift this test exists to catch.
    expect(source).not.toMatch(/private\s+canRetryMethod/);
    // Which of the two shared predicates it uses is its own business: the managers
    // reach the rule through isRetryableRequest, the buyer app through canRetryMethod.
    expect(source).toMatch(/canRetryMethod\(|isRetryableRequest\(/);
    if (keepsOwnRetryLoop) expect(source).not.toMatch(/status\s*>=\s*500/);
  });
});

// The buyer app is the third client of the same rule, and its 429 arm is the one
// place a retry could quietly put a request back on the wire. These cases drive the
// real instance through a real adapter and count attempts.
describe("the buyer app does not send a refused request again", () => {
  const loadInstance = () => {
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const instance = require("../../apps/user-ui/src/utils/axiosInstance").default;
    return instance;
  };

  // Answers 429 `failures` times, then 200. A zero retry-after keeps the test
  // instant; the branch reads that header before its own backoff.
  const adapterCounting = (failures: number) => {
    let calls = 0;
    const adapter = async (config: any) => {
      calls += 1;
      const failed = calls <= failures;
      const response = {
        data: {},
        status: failed ? 429 : 200,
        statusText: failed ? "Too Many Requests" : "OK",
        headers: { "retry-after": "0" },
        config,
      };
      if (failed) {
        const error: any = new Error("status 429");
        error.isAxiosError = true;
        error.config = config;
        error.response = response;
        throw error;
      }
      return response;
    };
    return { adapter, calls: () => calls };
  };

  it("sends a refused GET once and no more", async () => {
    // A 429 is the server refusing the request, so the refusal itself is the answer.
    // Sending it again is refused again and counts again: one page load used to cost
    // four of the buyer's thirty an hour on the case route.
    const instance = loadInstance();
    const counter = adapterCounting(1);
    instance.defaults.adapter = counter.adapter;
    await expect(instance.get("/order/api/get-order-details/1")).rejects.toBeTruthy();
    expect(counter.calls()).toBe(1);
  });

  it("never sends a POST again after a 429", async () => {
    const instance = loadInstance();
    const counter = adapterCounting(1);
    instance.defaults.adapter = counter.adapter;
    await expect(instance.post("/order/api/create-order", {})).rejects.toBeTruthy();
    expect(counter.calls()).toBe(1);
  });
});

describe("a code that is one of the package's catch-all sentences is not a marker", () => {
  // The prose rule already exempted the four catch-alls: they say nothing a reader can act on, so
  // a 5xx carrying one stays retryable. A code carrying the same words is the same non-answer in
  // the other field, and read as a marker it ends the retry and leaves the breaker with nothing
  // to count - a generic message with a dead end, which is the pair these sentences exist to
  // prevent.
  const withCode = (code: string) => ({ response: { status: 500, data: { code } } });
  it.each([
    ["Internal Server Error", true],
    ["Internal server error", true],
    ["Database error", true],
    ["Service unavailable", true],
    // And the same failures in the spelling a code carries: the name rather than the sentence.
    // `INTERNAL_SERVER_ERROR` is written as a code in this tree today, and read as a marker it is
    // the pair the sentences exist to prevent - a generic message with a dead end, and a breaker
    // that never learns the service is failing.
    ["INTERNAL_SERVER_ERROR", true],
    ["DATABASE_ERROR", true],
    ["SERVICE_UNAVAILABLE", true],
    // Exact and case-sensitive, which is what makes the comment above a rule rather than a note
    // about today's tree: a route that spells its own code in another case has something to say,
    // and a loose match on these words would one day swallow a real code that contains them.
    ["internal_server_error", false],
    ["Internal_Server_Error", false],
    // Exactness, not just case: a contains or prefix match on these names would swallow a route
    // code that happens to start with one, and the comment above says that must not happen. These
    // two rows are what make it a rule - widening the lookup to a prefix or a substring reds them.
    ["INTERNAL_SERVER_ERROR_DETAIL", false],
    ["DATABASE_ERROR_TIMEOUT", false],
    ["RECORD_UNREADABLE", false],
    // The gateway's own code is the exception the rule already carries: a service that is down is
    // exactly what a retry wants, and that class is asked about before the code is read.
    ["upstream_unreachable", true],
  ])("a 500 whose code is %s is retryable: %s", (code, retryable) => {
    expect(isRetryableRequest(withCode(code), { method: "GET" })).toBe(retryable);
  });

  it("carries the name as well as the sentence, in the field a code arrives in", () => {
    // One case per reader: the retry rule sends it again, the query layer spends an attempt on it,
    // and the breaker counts it. A change that moved only one of the three would leave the other
    // two answering the old way, which is how the code rule came to differ from the prose rule.
    const named = withCode("INTERNAL_SERVER_ERROR");
    expect(isRetryableRequest(named, { method: "GET" })).toBe(true);
    expect(mayRetryQuery(0, named, 3)).toBe(true);
  });

  it("and the query layer spends an attempt on it too, which is the third reader", () => {
    // mayRetryQuery asks the same predicate, so the exemption moves the query path as well: a
    // catch-all code is no longer a reason to refuse a second attempt, and the budget is what
    // decides. Without this row the change to that path had nothing watching it.
    expect(mayRetryQuery(0, withCode("Database error"), 3)).toBe(true);
    // The budget still decides: exhausted means no attempt, whatever the code.
    expect(mayRetryQuery(3, withCode("Database error"), 3)).toBe(false);
    // And a real route code is still a decision at this layer, budget or no budget.
    expect(mayRetryQuery(0, withCode("RECORD_UNREADABLE"), 3)).toBe(false);
  });
});
