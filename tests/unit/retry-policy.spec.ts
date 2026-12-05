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
  const managers = [
    "apps/admin-ui/src/utils/requestManager.ts",
    "apps/seller-ui/src/utils/requestManager.ts",
  ];

  it.each(managers)("%s imports the shared rule and keeps no copy of its own", (file) => {
    const source = fs.readFileSync(path.join(__dirname, "../..", file), "utf8");
    expect(source).toContain('from "@packages/utils/http/retry-policy"');
    // A local definition would be the drift this test exists to catch.
    expect(source).not.toMatch(/private\s+canRetryMethod/);
    expect(source).not.toMatch(/status\s*>=\s*500/);
  });
});
