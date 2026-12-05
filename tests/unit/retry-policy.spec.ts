// A rule that says "never retry a write" is only worth having if it fails the day
// someone widens it. These cases are the rule, and the last test pins that both
// consoles use this one predicate instead of each keeping its own copy.
import fs from "fs";
import path from "path";
import { canRetryMethod, isRetryableRequest } from "@packages/utils/http/retry-policy";

const status = (code: number) => ({ response: { status: code } });
const noResponse = () => new Error("socket hang up");

describe("a retry is only ever safe for a read", () => {
  const cases: Array<[string, string, any, boolean]> = [
    ["GET 500", "GET", status(500), true],
    ["HEAD 503", "HEAD", status(503), true],
    ["GET 429", "GET", status(429), true],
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
    expect(source).toMatch(/canRetryMethod\(/);
    if (keepsOwnRetryLoop) expect(source).not.toMatch(/status\s*>=\s*500/);
  });
});

// The buyer app is the third client of the same rule, and its 429 branch is the
// one place a later edit could quietly put a write back on the retry path. These
// two cases drive the real instance through a real adapter and count attempts.
describe("the buyer app retries a 429 for a read and not for a write", () => {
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

  it("sends a GET again after a 429", async () => {
    const instance = loadInstance();
    const counter = adapterCounting(1);
    instance.defaults.adapter = counter.adapter;
    const res = await instance.get("/order/api/get-order-details/1");
    expect(res.status).toBe(200);
    expect(counter.calls()).toBe(2);
  });

  it("never sends a POST again after a 429", async () => {
    const instance = loadInstance();
    const counter = adapterCounting(1);
    instance.defaults.adapter = counter.adapter;
    await expect(instance.post("/order/api/create-order", {})).rejects.toBeTruthy();
    expect(counter.calls()).toBe(1);
  });
});
