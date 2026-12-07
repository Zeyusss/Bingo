// Row 840. The payments page is the seller's per-order money screen, and it had
// no way to see money that is disputed but not yet back, or a refund the shop
// owes and has not sent. Two pills now sit beside the platform fee, each only
// when its amount is above zero, so a page with nothing at risk reads exactly
// as it did before.
//
// This is a source assertion, not a render: the page needs react-query, the
// table harness and axios to mount, and a mount here would prove less about the
// copy than reading it. The card's own line is rendered and read off the page
// in revenue-card-at-risk-line.spec.tsx.
import { readFileSync } from "fs";
import { join } from "path";

const PAGE = readFileSync(
  join(__dirname, "../..", "apps/seller-ui/src/app/(routes)/dashboard/payments/page.tsx"),
  "utf8"
);

describe("the payments page names money at risk and money owed", () => {
  it("shows the at-risk pill only above zero, and says it is a chargeback", () => {
    expect(PAGE).toMatch(/\(summary\.atRiskTotal \|\| 0\) > 0 && \(/);
    expect(PAGE).toMatch(/At risk: \{formatEgp\(summary\.atRiskTotal\)\} \(open chargeback\)/);
  });

  it("shows the owed pill only above zero, and keeps it apart from revenue", () => {
    expect(PAGE).toMatch(/\(summary\.owedTotal \|\| 0\) > 0 && \(/);
    expect(PAGE).toMatch(/Owed, not sent: \{formatEgp\(summary\.owedTotal\)\}/);
  });

  it("falls back to zero for both, so an older server response cannot print NaN", () => {
    const fallback = PAGE.match(/const summary = data\?\.summary \|\| \{([^}]*)\}/);
    expect(fallback).not.toBeNull();
    expect(fallback![1]).toContain("atRiskTotal: 0");
    expect(fallback![1]).toContain("owedTotal: 0");
  });
});
