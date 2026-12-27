/**
 * @jest-environment jsdom
 */
// Row 1355. The admin order screen printed "undefined EGP off" for an order whose
// coupon had been deleted, and printed a code's CURRENT terms beside an amount worked
// out when the order was placed. An order stores the code string and the amount and
// nothing about what the code was worth, so the screen cannot state the terms for
// certain. These drive the real page and read the whole discount line: the assertion is
// on the rendered text, not on one key, because "undefined" can come from any piece.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "64b7f0f0f0f0f0f0f0f0f0f0" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a>,
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const adminGetMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => adminGetMock(...args), put: jest.fn() },
}));

import AdminOrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

afterEach(() => {
  cleanup();
  adminGetMock.mockReset();
});

const order = (extra: any = {}) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Pending",
  deliveryStatus: "Ordered",
  total: 180,
  discountAmount: 20,
  paymentMethod: "Cash on Delivery",
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
});

const lineOf = async (label: RegExp) => {
  const el = await screen.findByText(label);
  // The value is the label's sibling span: the text the person reads after the label.
  return (el.nextElementSibling?.textContent ?? "").replace(/\s+/g, " ").trim();
};
// The value block: the amount span and the parenthetical span, as rendered.
const valueSpans = async () => {
  const label = await screen.findByText(/^Discount:/);
  const block = label.nextElementSibling as HTMLElement;
  return { label, block, amount: block.children[0] as HTMLElement, note: block.children[1] as HTMLElement };
};
const mountWith = async (extra: any) => {
  adminGetMock.mockResolvedValue({ data: { order: order(extra) } });
  render(<AdminOrderPage />);
  await waitFor(() => expect(adminGetMock).toHaveBeenCalled());
};

describe("a coupon that still exists, made before the order", () => {
  it("renders the percentage line exactly as it always did", async () => {
    await mountWith({
      couponCode: { public_name: "Ten off", discountType: "percentage", discountValue: 10, createdAt: "2026-11-01T00:00:00Z" },
      couponCodeUsed: "SAVE10",
    });
    expect(await lineOf(/^Discount:/)).toBe("-20.00 EGP (10% off)");
    expect(await lineOf(/^Coupon Used:/)).toBe("Ten off");
  });

  it("renders the flat line exactly as it always did", async () => {
    await mountWith({
      couponCode: { public_name: "Five off", discountType: "flat", discountValue: 5, createdAt: "2026-11-01T00:00:00Z" },
      couponCodeUsed: "FIVE",
    });
    expect(await lineOf(/^Discount:/)).toBe("-20.00 EGP (5 EGP off)");
  });

  it("still renders it when the server sent no createdAt (an older server)", async () => {
    await mountWith({
      couponCode: { public_name: "Ten off", discountType: "percentage", discountValue: 10 },
      couponCodeUsed: "SAVE10",
    });
    expect(await lineOf(/^Discount:/)).toBe("-20.00 EGP (10% off)");
  });
});

describe("a coupon that no longer exists", () => {
  it("says so, names the code, and never prints undefined", async () => {
    await mountWith({ couponCode: null, couponCodeUsed: "SAVE10" });
    const line = await lineOf(/^Discount:/);
    expect(line).toBe("-20.00 EGP (code SAVE10 no longer exists, so its terms are not shown)");
    expect(line).not.toMatch(/undefined|NaN/);
    // The code string the order holds still shows where the name used to be.
    expect(await lineOf(/^Coupon Used:/)).toBe("SAVE10");
    expect(document.body.textContent).not.toMatch(/undefined/);
  });

  it("still says something true when the order has no code string either", async () => {
    await mountWith({ couponCode: null, couponCodeUsed: null });
    const line = await lineOf(/^Discount:/);
    expect(line).toBe("-20.00 EGP (the coupon no longer exists, so its terms are not shown)");
    expect(line).not.toMatch(/undefined/);
    expect(screen.queryByText(/^Coupon Used:/)).toBeNull();
  });
});

describe("a code deleted and created again after the order", () => {
  it("does not print the new row's terms or name as the order's", async () => {
    await mountWith({
      couponCode: { public_name: "Twenty off", discountType: "percentage", discountValue: 20, createdAt: "2026-12-05T00:00:00Z" },
      couponCodeUsed: "SAVE10",
    });
    const line = await lineOf(/^Discount:/);
    expect(line).toBe("-20.00 EGP (code SAVE10 was deleted and re-made after this order, so its terms are not shown)");
    expect(line).not.toMatch(/20%/);
    expect(await lineOf(/^Coupon Used:/)).toBe("SAVE10");
    expect(document.body.textContent).not.toMatch(/Twenty off/);
  });
});

describe("an order with no discount", () => {
  it("prints no discount line at all", async () => {
    await mountWith({ discountAmount: 0, couponCode: null, couponCodeUsed: null });
    await screen.findByText(/order total|total paid/i);
    expect(screen.queryByText(/^Discount:/)).toBeNull();
  });
});

describe("how the line is laid out", () => {
  const expectTopAligned = async () => {
    const { label } = await valueSpans();
    // The label is aligned to the top of the value, not centred beside a wrapped caveat's
    // middle line. jsdom has no layout: this pins the class that does it, and a rendered
    // measurement is the visual check.
    expect(String((label.parentElement as HTMLElement).className).split(/\s+/)).toContain("items-start");
    expect((label.parentElement as HTMLElement).className).not.toContain("items-center");
  };

  it("keeps the amount green and mutes a caveat that says the terms are not shown", async () => {
    await mountWith({ couponCode: null, couponCodeUsed: "SAVE10" });
    const { amount, note } = await valueSpans();
    expect(String(amount.className).split(/\s+/)).toContain("text-green-400");
    expect(String(note.className).split(/\s+/)).toContain("text-gray-400");
    expect(note.className).not.toContain("green");
    await expectTopAligned();
  });

  it("mutes the recreated-code caveat the same way", async () => {
    await mountWith({
      couponCode: { public_name: "Twenty off", discountType: "percentage", discountValue: 20, createdAt: "2026-12-05T00:00:00Z" },
      couponCodeUsed: "SAVE10",
    });
    const { amount, note } = await valueSpans();
    expect(String(amount.className).split(/\s+/)).toContain("text-green-400");
    expect(String(note.className).split(/\s+/)).toContain("text-gray-400");
    expect(note.className).not.toContain("green");
  });

  it("leaves a live code's line exactly as it was: one green span with the whole line", async () => {
    await mountWith({
      couponCode: { public_name: "Ten off", discountType: "percentage", discountValue: 10, createdAt: "2026-11-01T00:00:00Z" },
      couponCodeUsed: "SAVE10",
    });
    const { label, block } = await valueSpans();
    // The signed row is untouched: one span, green, holding the whole line, no split into
    // an amount and a note. Splitting it would also change kerning at the seam and move
    // the last glyph, which is why the live case keeps the old markup.
    expect(block.tagName).toBe("SPAN");
    expect(block.children.length).toBe(0);
    expect(String(block.className).split(/\s+/)).toContain("text-green-400");
    expect(block.textContent).toBe("-20.00 EGP (10% off)");
    await expectTopAligned();
    expect(label).toBeTruthy();
  });
});
