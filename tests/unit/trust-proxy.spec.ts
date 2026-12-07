// TRUST_PROXY decides where a rate limiter's key comes from, so the ladder is
// worth pinning directly. The default is what stops a direct peer choosing its own
// bucket: it must be a range list, never a hop count, because a hop count makes
// req.ip the rightmost x-forwarded-for entry.
import { forwardedClientAddress, parseTrustProxy } from "../../packages/utils/trust-proxy";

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

// The same ladder where there is no socket to start from: a Next route handler.
// Only a hop count can be honoured there, and only the entries the trusted proxy
// appended are read - everything else is null, which a limiter must read as "no
// address I can believe".
describe("forwardedClientAddress", () => {
  it("reads the entry the trusted proxy appended, not the one the caller wrote", () => {
    // One trusted proxy: the rightmost entry is its peer, the rest is whatever the
    // caller put in the header.
    expect(forwardedClientAddress("1.2.3.4, 198.51.100.9", 1)).toBe("198.51.100.9");
    expect(forwardedClientAddress("1.2.3.4, 198.51.100.9, 203.0.113.7", 1)).toBe("203.0.113.7");
    // Two trusted proxies: the second from the right.
    expect(forwardedClientAddress("1.2.3.4, 198.51.100.9, 203.0.113.7", 2)).toBe("198.51.100.9");
  });

  it("believes no header when no hop count is configured", () => {
    // Unset is the range-list default, which needs the peer address to evaluate;
    // false trusts nothing; an address list is the same as unset here.
    expect(forwardedClientAddress("1.2.3.4", parseTrustProxy(undefined))).toBeNull();
    expect(forwardedClientAddress("1.2.3.4", parseTrustProxy("false"))).toBeNull();
    expect(forwardedClientAddress("1.2.3.4", parseTrustProxy("10.0.0.0/8"))).toBeNull();
  });

  it("answers null when the chain is shorter than the trusted hops", () => {
    // With two trusted hops and one entry, the address that would answer is the
    // direct peer's, which a header-only runtime does not have.
    expect(forwardedClientAddress("1.2.3.4", 2)).toBeNull();
    expect(forwardedClientAddress(undefined, 1)).toBeNull();
    expect(forwardedClientAddress("", 1)).toBeNull();
  });

  it("answers null for an entry that is not an address", () => {
    // A port, a hostname or junk must not become a key.
    expect(forwardedClientAddress("1.2.3.4:8080", 1)).toBeNull();
    expect(forwardedClientAddress("unknown", 1)).toBeNull();
    expect(forwardedClientAddress(" ,  ", 1)).toBeNull();
  });

  it("keeps an IPv6 client as itself, for the limiter to aggregate", () => {
    expect(forwardedClientAddress("2001:db8::1, 2001:db8::2", 1)).toBe("2001:db8::2");
  });
});
