// TRUST_PROXY decides where a rate limiter's key comes from, so the ladder is
// worth pinning directly. The default is what stops a direct peer choosing its own
// bucket: it must be a range list, never a hop count, because a hop count makes
// req.ip the rightmost x-forwarded-for entry.
import { parseTrustProxy } from "../../packages/utils/trust-proxy";

const DEFAULT = "loopback, linklocal, uniquelocal";

it("defaults to the range list that trusts private and loopback peers", () => {
  expect(parseTrustProxy(undefined)).toBe(DEFAULT);
  expect(parseTrustProxy("")).toBe(DEFAULT);
  expect(parseTrustProxy("   ")).toBe(DEFAULT);
});

it("takes a hop count as a number, not a string", () => {
  expect(parseTrustProxy("1")).toBe(1);
  expect(parseTrustProxy("2")).toBe(2);
});

it("takes false as false, whatever its case", () => {
  expect(parseTrustProxy("false")).toBe(false);
  expect(parseTrustProxy("FALSE")).toBe(false);
  expect(parseTrustProxy("False")).toBe(false);
});

it("takes an address list as given", () => {
  expect(parseTrustProxy("10.0.0.0/8")).toBe("10.0.0.0/8");
  expect(parseTrustProxy("10.0.0.0/8, 192.168.0.0/16")).toBe("10.0.0.0/8, 192.168.0.0/16");
  expect(parseTrustProxy(" 10.0.0.0/8 ")).toBe("10.0.0.0/8");
});

it("refuses true, which would let a client choose its own bucket", () => {
  // Trusting every hop makes req.ip the leftmost x-forwarded-for entry, which is
  // the value the caller wrote. Every per-address limit becomes per-header.
  expect(() => parseTrustProxy("true")).toThrow(/x-forwarded-for/);
  expect(() => parseTrustProxy("true")).toThrow(/TRUST_PROXY=10\.0\.0\.0\/8/);
});

it("refuses true in any case, rather than falling through to the address list", () => {
  // "TRUE" matches no range, so a case-sensitive compare would return the string,
  // Express would trust nothing, and the bucket would collapse silently - the
  // opposite of what the refusal is for.
  expect(() => parseTrustProxy("TRUE")).toThrow(/x-forwarded-for/);
  expect(() => parseTrustProxy("True")).toThrow(/x-forwarded-for/);
  expect(() => parseTrustProxy(" tRuE ")).toThrow(/x-forwarded-for/);
});
