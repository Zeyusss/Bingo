/**
 * @jest-environment jsdom
 */
// A rail's name and its field have to describe the same thing.
//
// Two rails in the table were named after the plumbing rather than the choice. "Bank wallet"
// sat beside Vodafone Cash, Etisalat Cash and Orange Cash - three mobile wallets whose "Wallet
// number" field needs no explaining - so nothing on the screen said which wallet, or that this
// one is a bank product at all.
//
// A third suspected gap - that swift_wire's identifier "bank" had no label and its field read
// "Identifier" - was not real: swift_wire's identifier is "swift", its family is "bank", and
// "swift" already had a label. The argument order in needsAccount is (name, family, identifier,
// reason), and reading the family as the identifier is how the suspicion started.
//
// The hint lives on the table rather than in the form because it is a fact about the rail: four
// rails take an msisdn and only one of them needs a sentence saying whose number it wants.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("apps/seller-ui/src/utils/reauth-prompt", () => ({
  __esModule: true,
  reauthWasDeclined: jest.fn(() => false),
}));

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { destinationCapability } from "@packages/utils/seller-payout-destinations";
import { PayoutDestinationForm } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/PayoutDestinationForm";

afterEach(cleanup);

const chooseRail = (type: string) => {
  const select = screen.getByRole("combobox", { name: /where the money should go/i });
  fireEvent.change(select, { target: { value: type } });
};

describe("the rail names and their fields", () => {
  it("names the bank wallet as a bank product and says whose number it wants", () => {
    const capability = destinationCapability("bank_wallet");
    expect(capability?.name).toBe("Bank mobile wallet");
    // The exact sentence, not a fragment of it. An earlier version read "... - not a Vodafone,
    // Etisalat or Orange Cash number", which described a rule this rail does not keep: all four
    // wallet rails take the same MSISDN /^0\d{10}$/, so a bank wallet registered to a Vodafone
    // line was told its own number was the wrong one. A case that matches a fragment would not
    // notice a forbidding clause coming back.
    expect(capability?.identifierHint).toBe(
      "The mobile number you registered with your bank's wallet.",
    );
    // The other three msisdn rails are mobile wallets whose number needs no explaining, so
    // they carry no hint - the sentence is about this rail, not about the identifier kind.
    for (const rail of ["vodafone", "etisalat", "orange"]) {
      expect(destinationCapability(rail)?.identifierHint).toBeUndefined();
    }
  });

  it("holds the bank card rail's whole sentence, not a fragment of it", () => {
    // The rail #1645 renamed and explained, and until this case the only rail in the file whose
    // hint nothing held: `bank_card` did not appear in this spec at all, so its sentence could be
    // reworded, shortened or emptied with every gate green. The comment on the bank wallet's
    // assertion above is the reason this is a whole-sentence `toBe` rather than a match: a
    // fragment passes while the sentence changes around it, and the half that matters here is
    // the second one - the bank code beside the field is what routes the money, for a card, an
    // account number and an IBAN alike. A rail that stopped saying that would still match
    // "card number".
    expect(destinationCapability("bank_card")?.identifierHint).toBe(
      "A card number, an account number, or an IBAN. Whichever you enter, the bank code below is what tells us which bank to send it to.",
    );
  });

  it("renders that hint under the field, and only for the rail that has one", () => {
    render(<PayoutDestinationForm onSaved={jest.fn()} onCancel={jest.fn()} />);

    chooseRail("vodafone");
    expect(screen.queryByText(/registered with your bank/i)).toBeNull();

    chooseRail("bank_wallet");
    expect(screen.getByText(/registered with your bank/i)).toBeTruthy();
  });

  it("renders the bank card rail's hint, attached to its field as the description", () => {
    // The capability assertion above holds the words; this holds that they reach the screen. An
    // assertion on the table alone would pass with the form never reading it - which is the shape
    // the row was filed about, one layer down.
    render(<PayoutDestinationForm onSaved={jest.fn()} onCancel={jest.fn()} />);
    chooseRail("bank_card");

    const sentence = destinationCapability("bank_card")?.identifierHint as string;
    const field = screen.getByLabelText("Account number or IBAN") as HTMLInputElement;
    const describedBy = field.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy as string)?.textContent).toBe(sentence);
  });

  // The hint is a description of the field, not part of its name. It sat inside the label once,
  // so the field's accessible name was "Wallet numberThe mobile number registered with your
  // bank's wallet - ..." and getByLabelText("Wallet number") stopped matching: a screen reader
  // announced that whole sentence as the name of a money field. The name has to stay a name.
  it("keeps the hint out of the field's name and attaches it as the description", () => {
    render(<PayoutDestinationForm onSaved={jest.fn()} onCancel={jest.fn()} />);
    chooseRail("bank_wallet");

    const field = screen.getByLabelText("Wallet number") as HTMLInputElement;
    expect(field.closest("label")?.textContent).toBe("Wallet number");

    const describedBy = field.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy as string)?.textContent).toMatch(
      /registered with your bank/i,
    );
  });

  // The other rails have no hint, so their field carries no description at all rather than an
  // empty one pointing at nothing.
  it("gives a rail without a hint no aria-describedby", () => {
    render(<PayoutDestinationForm onSaved={jest.fn()} onCancel={jest.fn()} />);
    chooseRail("vodafone");

    const field = screen.getByLabelText("Wallet number") as HTMLInputElement;
    expect(field.getAttribute("aria-describedby")).toBeNull();
  });
});
