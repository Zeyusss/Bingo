// The answers an approval may carry, per destination.
//
// The approve dialog used to offer all four channels' windows to every request, so an admin
// could promise "Arrives immediately" on a post destination - the same false promise the
// preselection made, arriving through a dropdown instead of being chosen for them. The list is
// derived from the request's own issuer now, and these cases red when it stops being derived:
// the wallet's label appearing on a post destination is the defect itself.
import fs from "fs";
import path from "path";
import {
  SETTLEMENT_NOT_SCHEDULED,
  settlementChoiceHelper,
  settlementChoicePrompt,
  settlementChoicesFor,
  settlementForIssuer,
} from "@packages/utils/seller-withdrawal";

const ISSUERS = [
  "vodafone",
  "etisalat",
  "orange",
  "bank_wallet",
  "bank_card",
  "instant_bank",
  "post",
] as const;

describe("the answers an approval may carry", () => {
  it("offers the unscheduled answer and the destination's own window, and nothing else", () => {
    for (const issuer of ISSUERS) {
      expect(settlementChoicesFor(issuer)).toEqual([
        SETTLEMENT_NOT_SCHEDULED,
        settlementForIssuer(issuer).label,
      ]);
    }
  });

  it("does not offer a wallet's instant promise on a post destination", () => {
    const post = settlementChoicesFor("post");
    expect(post).not.toContain(settlementForIssuer("vodafone").label);
    expect(post).toContain(settlementForIssuer("post").label);
    // And the other direction: a wallet cannot be promised a bank's three working days.
    expect(settlementChoicesFor("vodafone")).not.toContain(
      settlementForIssuer("bank_card").label,
    );
  });

  it("offers nothing but the unscheduled answer for an issuer the table does not know", () => {
    expect(settlementChoicesFor("something_new")).toEqual([SETTLEMENT_NOT_SCHEDULED]);
    expect(settlementChoicesFor(null)).toEqual([SETTLEMENT_NOT_SCHEDULED]);
    expect(settlementChoicesFor(undefined)).toEqual([SETTLEMENT_NOT_SCHEDULED]);
  });

  it("preselects nothing: the first answer is the one that promises no time", () => {
    // The select opens on "Choose one", and this pins that the first real entry is the honest
    // one, so a screen that ever falls back to the first entry cannot fall back to a window.
    for (const issuer of ISSUERS) {
      expect(settlementChoicesFor(issuer)[0]).toBe(SETTLEMENT_NOT_SCHEDULED);
    }
  });

  it("describes only the answers the list is offering", () => {
    // A channel with a window: the prompt names the choice, the helper names whose clock it is.
    expect(settlementChoicePrompt("post")).toContain("pick the channel's own time");
    expect(settlementChoiceHelper("bank_card")).toContain(
      "counts from when the transfer is sent",
    );
    // No window: there is no channel time to pick, so neither sentence may mention one - a
    // screen that tells an admin to pick an option that is not there reads as a bug.
    for (const issuer of ["something_new", null, undefined]) {
      expect(settlementChoicePrompt(issuer)).not.toContain("channel's own time");
      expect(settlementChoicePrompt(issuer)).toContain("nothing is scheduled yet");
      expect(settlementChoiceHelper(issuer)).not.toContain("counts from when");
      expect(settlementChoiceHelper(issuer)).toContain("not been scheduled yet");
    }
  });

  it("is the list the admin screen asks for, from the request it is deciding", () => {
    const source = fs.readFileSync(
      path.join(
        __dirname,
        "../../apps/admin-ui/src/app/dashboard/withdrawals/page.tsx",
      ),
      "utf8",
    );
    expect(source).toContain("settlementChoicesFor(open.row.methodType)");
    // The copy around the control follows the same request: a sentence written once for every
    // destination would offer a choice the list does not.
    expect(source).toContain("settlementChoicePrompt(open.row.methodType)");
    expect(source).toContain("settlementChoiceHelper(open.row.methodType)");
    // The refusal is rendered inside the modal, not only in a toast that fades: the admin has to
    // be able to read why the click failed while the control is still in front of them.
    expect(source).toContain("setDecideError");
    // The value is rendered inside the modal, after the settlement control and before the
    // buttons: without this the admin gets a toast that fades and a Record button that keeps
    // failing with the same reason on screen for two seconds.
    expect(source).toContain("{decideError}");
    expect(source.indexOf("{decideError}")).toBeGreaterThan(
      source.indexOf("settlementChoiceHelper(open.row.methodType)"),
    );
    // No static list to fall back to: the four windows used to live here as a constant.
    expect(source).not.toContain("SETTLEMENT_CHOICES");
  });
});
