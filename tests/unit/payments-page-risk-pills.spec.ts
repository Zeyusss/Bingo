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
    expect(PAGE).toMatch(/\(summary\?\.atRiskTotal \|\| 0\) > 0 && \(/);
    expect(PAGE).toMatch(/At risk: \{formatEgp\(summary\?\.atRiskTotal \?\? 0\)\} \(open chargeback\)/);
  });

  it("shows the refund pill for a priced total, an unpriced count, or both", () => {
    // Not "Owed": this figure is money the shop still has to send back to buyers, and it
    // sits beside "Your earnings (after refunds)", where "Owed" reads as money the
    // platform is holding for the seller. The direction is in the pill, not a footnote.
    //
    // The pill is shown on either fact: a total above zero, or a count of rows whose
    // refund nobody priced. A pill that vanished when the only refunds on the shop were
    // unpriced was the defect - it disappeared on the one shape where the seller most
    // needs to see that something is waiting.
    expect(PAGE).toMatch(
      /\(\(summary\?\.owedTotal \|\| 0\) > 0 \|\| \(summary\?\.owedUnknownCount \|\| 0\) > 0 \|\| \(summary\?\.owedVerifyingCount \|\| 0\) > 0\)/,
    );
    // Mixed: the priced total, then the count.
    expect(PAGE).toMatch(/Refunds still to send: \$\{formatEgp\(summary\?\.owedTotal \?\? 0\)\} \(back to buyers\)/);
    expect(PAGE).toMatch(/we could not price/);
    // Unknown only: no figure is invented, and the pill still says something true.
    expect(PAGE).toMatch(/Refunds still to send: none we can price/);
    expect(PAGE).not.toMatch(/Owed, not sent/);
    // A refund the provider has not confirmed gets its own line, because it is neither a
    // figure to send nor a row missing a price.
    expect(PAGE).toMatch(/whose refund the provider has not confirmed/);
  });

  it("no longer defaults the whole summary to zeros, and still cannot print NaN", () => {
    // This case used to pin `data?.summary || { ...zeros }` as the guard against NaN on an older
    // server response. That default is the defect the zero-badges cut removes: it made a failed
    // read render as a shop that had earned nothing. The guard is per figure now - every money
    // badge reads through `figureText`, which takes a finite number or names the state of the
    // request, and every optional pill reads `summary?.x || 0` - so a field an older response
    // omits is absent rather than NaN, and a response that never arrived prints no figure at all.
    expect(PAGE).not.toMatch(/const summary = data\?\.summary \|\| \{/);
    expect(PAGE).toMatch(/const summary = data\?\.summary;/);
    // The figure's own guard, in its current shape: a finite number prints a figure, and
    // anything else names the state of the request. The expression grew a second arm when a
    // settled-but-paused read started saying "as of the last read", so this pins the guard
    // itself rather than the whole ternary - a case that pinned the ternary's text redded on a
    // change that kept the rule it was written for.
    expect(PAGE).toMatch(/typeof value === "number" && Number\.isFinite\(value\)/);
    expect(PAGE).toMatch(/formatEgp\(value\)/);
    expect(PAGE).toMatch(/: figureState;/);
    expect(PAGE).toMatch(/\(summary\?\.owedUnknownCount \|\| 0\) > 0/);
  });
});
