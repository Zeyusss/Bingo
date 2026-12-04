// One currency in the admin, and a cancelled order that does not look like a
// pending one. Both were per-screen decisions before this: the orders table
// printed a bare "$" beside the payments table's "EGP", and Cancelled fell
// through to the same yellow as Pending.
import { formatEgp, orderStatusClass } from "../../apps/admin-ui/src/utils/format-currency";

describe("admin money display", () => {
  it("writes an amount as EGP with two decimals", () => {
    expect(formatEgp(120)).toBe("120.00 EGP");
    expect(formatEgp(120.5)).toBe("120.50 EGP");
    expect(formatEgp("120.456")).toBe("120.46 EGP");
  });

  it("groups the thousands, so a six-figure total is readable", () => {
    expect(formatEgp(1234567)).toBe("1,234,567.00 EGP");
    expect(formatEgp(12500.5)).toBe("12,500.50 EGP");
  });

  it("does not print NaN or a bare number for a missing total", () => {
    expect(formatEgp(null)).toBe("0.00 EGP");
    expect(formatEgp(undefined)).toBe("0.00 EGP");
    expect(formatEgp("not a number")).toBe("0.00 EGP");
  });

  it("gives Cancelled its own colour, not the Pending one", () => {
    const paid = orderStatusClass("Paid");
    const pending = orderStatusClass("Pending");
    const cancelled = orderStatusClass("Cancelled");

    expect(new Set([paid, pending, cancelled]).size).toBe(3);
    expect(cancelled).not.toBe(pending);
  });

  it("matches the status regardless of case, and falls back for an unknown one", () => {
    expect(orderStatusClass("cancelled")).toBe(orderStatusClass("Cancelled"));
    expect(orderStatusClass("something new")).toBe("bg-gray-100 text-gray-800");
    expect(orderStatusClass(undefined)).toBe("bg-gray-100 text-gray-800");
  });
});
