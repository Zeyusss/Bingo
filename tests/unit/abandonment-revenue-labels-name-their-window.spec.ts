// A money figure whose caption names neither its window nor its basis is a
// number a reader cannot reconcile.
//
// Row 745. The admin abandonment funnel prints two revenue cards in the same
// grid as a third that says "Last 7 Days Conversion". The two money figures are
// read over thirty days - the handler asks for `createdAt: { gte: thirtyDaysAgo }`
// on both - and the earned figure sums net revenue on orders *placed* in that
// window, so a caption saying revenue was earned in the last thirty days claims
// money arrived in them. Neither card said either thing.
//
// Row 746. The seller's card has the opposite gap: its figures are read with no
// date bound at all, so they are all-time, and it said nothing about that.
//
// This spec pins each caption to the query behind it, in both directions: the
// admin captions claim thirty days and the admin reads carry that bound; the
// seller captions claim all time and the seller reads carry no date bound. A
// caption that drifts from its query fails here.
//
// The word "gross" is refused for the lost figure on purpose: an abandoned cart
// is money that never arrived, so there are no refunds inside it to be gross of.
import { readFileSync } from "fs";
import { join } from "path";

const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");

const ADMIN_FUNNEL = "apps/admin-ui/src/app/dashboard/abandoned-carts/AbandonmentFunnel.tsx";
const SELLER_CARD = "apps/seller-ui/src/shared/components/dashboard/AbandonmentAnalytics.tsx";
const ANALYTICS = "apps/order-service/src/controllers/order/analytics.ts";

// The two handlers share a file, so each claim is checked against its own body.
const handler = (name: string): string => {
  const source = read(ANALYTICS);
  const start = source.indexOf(`export const ${name}`);
  expect(start).toBeGreaterThan(-1);
  const rest = source.slice(start + 1);
  const nextExport = rest.indexOf("export const ");
  return nextExport === -1 ? rest : rest.slice(0, nextExport);
};

describe("the abandonment revenue captions name the period and basis their query reads", () => {
  it("admin funnel: earned says placed-in-thirty-days and net, lost says the window and what it is", () => {
    const funnel = read(ADMIN_FUNNEL);
    expect(funnel).toContain('Orders placed in the last 30 days, net{"\\u00A0"}of{"\\u00A0"}refunds');
    // The bound phrase must ship bound: a plain-space version would pass while the
    // screen shows something else, which is the whole point of the rule.
    expect(funnel).not.toContain("net of refunds");
    expect(funnel).toContain('Value of abandoned carts, last{"\\u00A0"}30{"\\u00A0"}days');
    expect(funnel).not.toContain("last 30 days,<");
    // Nothing on this card may call an abandoned cart's value gross.
    expect(funnel.toLowerCase()).not.toContain("gross");

    const admin = handler("getAdminAbandonmentAnalytics");
    // Both money reads carry the bound the captions name, and it is thirty days.
    const bounds = admin.match(/createdAt: \{ gte: thirtyDaysAgo \}/g) ?? [];
    expect(bounds.length).toBeGreaterThanOrEqual(2);
    expect(admin).toContain("const thirtyDaysAgo");
  });

  it("seller card: both figures say all time, and neither read carries a date bound", () => {
    const card = read(SELLER_CARD);
    expect(card).toContain('From completed orders, all{"\\u00A0"}time');
    expect(card).not.toContain("all time");
    expect(card).toContain('From abandoned carts, all{"\\u00A0"}time');

    const seller = handler("getSellerAbandonmentAnalytics");
    // All time means all time: a date bound appearing here makes the caption a lie.
    expect(seller).not.toContain("createdAt: { gte:");
    expect(seller).not.toContain("thirtyDaysAgo");
  });

  it("seller card: the earned figure names its basis, and the read it describes subtracts refunds", () => {
    const card = read(SELLER_CARD);
    expect(card).toContain('From completed orders, all{"\\u00A0"}time, net{"\\u00A0"}of{"\\u00A0"}refunds');
    // The basis must ship bound like the window: a plain-space version would pass
    // here while the screen shows something else.
    expect(card).not.toContain("net of refunds");

    // Row 416 made the figure net, and the caption may only say so because the
    // read takes the refunded part of each line off what the seller earned.
    const seller = handler("getSellerAbandonmentAnalytics");
    expect(seller).toContain("fetchRefundedLineDeductions(shopId)");
    expect(seller).toContain("refundDeductions.get(productId)");

    // The lost figure is money that never arrived, so it has no basis to name and
    // must not borrow the earned figure's.
    const lostLine = card.split("\n").find((line) => line.includes("From abandoned carts"));
    expect(lostLine).toBeTruthy();
    expect(lostLine as string).not.toContain("net");
  });
});
