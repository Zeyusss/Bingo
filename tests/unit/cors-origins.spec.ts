import { parseCorsOrigins } from "../../packages/utils/cors-origins";

describe("parseCorsOrigins", () => {
  it("trims entries and drops empty ones", () => {
    expect(parseCorsOrigins(" https://a.com , https://b.com,, ", "production")).toEqual([
      "https://a.com",
      "https://b.com",
    ]);
  });

  it("falls back to localhost when unset outside production", () => {
    expect(parseCorsOrigins(undefined, "development")).toEqual(["http://localhost:3000"]);
    expect(parseCorsOrigins("  ", undefined)).toEqual(["http://localhost:3000"]);
  });

  it("refuses to start unset in production only when required", () => {
    expect(() => parseCorsOrigins(undefined, "production", { requiredInProduction: true })).toThrow(/not set/);
    expect(parseCorsOrigins(undefined, "production")).toEqual(["http://localhost:3000"]);
  });

  it("names the cause for a default port and for capitals", () => {
    expect(() => parseCorsOrigins("https://a.com:443", "development")).toThrow(/default port/);
    expect(() => parseCorsOrigins("http://a.com:80", "development")).toThrow(/default port/);
    expect(() => parseCorsOrigins("https://A.com", "development")).toThrow(/capital letters/);
  });

  it("rejects a wildcard", () => {
    expect(() => parseCorsOrigins("*", "development")).toThrow(/not allowed/);
    expect(() => parseCorsOrigins("https://a.com,*", "development")).toThrow(/not allowed/);
  });

  it("rejects an entry that is not a URL or has a path", () => {
    expect(() => parseCorsOrigins("example.com", "development")).toThrow(/not a URL/);
    expect(() => parseCorsOrigins("https://a.com/app", "development")).toThrow(/origin only/);
    expect(() => parseCorsOrigins("https://a.com/", "development")).toThrow(/origin only/);
  });
});
