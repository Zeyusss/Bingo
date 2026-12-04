// Every screen in the shop now shows money through this one formatter, so its
// edge cases matter more than they look: a null total from an API, a string
// straight out of a JSON body, and a NaN from a bad sum all reach it.
import { formatEgp, formatEgpCompact, FREE_SHIPPING_THRESHOLD_EGP, CURRENCY } from "../../packages/utils/currency";

describe("formatEgp", () => {
  it("writes an amount as EGP with two decimals and separators", () => {
    expect(formatEgp(120)).toBe("120.00 EGP");
    expect(formatEgp(120.5)).toBe("120.50 EGP");
    expect(formatEgp(1234567)).toBe("1,234,567.00 EGP");
  });

  it("takes a string, the way an API sends it", () => {
    expect(formatEgp("120.456")).toBe("120.46 EGP");
    expect(formatEgp("5000")).toBe("5,000.00 EGP");
  });

  it("never prints NaN or a bare number for a missing total", () => {
    expect(formatEgp(null)).toBe("0.00 EGP");
    expect(formatEgp(undefined)).toBe("0.00 EGP");
    expect(formatEgp(NaN)).toBe("0.00 EGP");
    expect(formatEgp(Infinity)).toBe("0.00 EGP");
    expect(formatEgp("not a number")).toBe("0.00 EGP");
  });

  it("keeps the currency with the amount", () => {
    expect(formatEgp(0).endsWith(CURRENCY)).toBe(true);
    expect(formatEgp(0)).toBe(`0.00 ${CURRENCY}`);
  });
});

describe("formatEgpCompact", () => {
  it("drops the cents a chart tick has no room for", () => {
    expect(formatEgpCompact(1234.56)).toBe("1,235 EGP");
    expect(formatEgpCompact(0)).toBe("0 EGP");
  });

  it("handles the same bad input as the full formatter", () => {
    expect(formatEgpCompact(null)).toBe("0 EGP");
    expect(formatEgpCompact("nope")).toBe("0 EGP");
  });
});

describe("the free-shipping threshold", () => {
  it("is one number, in EGP", () => {
    expect(FREE_SHIPPING_THRESHOLD_EGP).toBe(5000);
    expect(formatEgp(FREE_SHIPPING_THRESHOLD_EGP)).toBe("5,000.00 EGP");
  });
});
