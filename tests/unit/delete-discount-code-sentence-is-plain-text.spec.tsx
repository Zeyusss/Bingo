/** @jest-environment jsdom */
// What a seller reads at the moment they are about to destroy something.
//
// The confirmation printed `This action **cannot be undone**.` - markdown emphasis in a component
// that renders no markdown - so the asterisks were the sentence. Nothing asserted what a person
// sees, which is why it survived: every check of this screen had been a check of the source.
//
// The assertions below are on the rendered paragraph, not the file. The one that matters is the
// last: no asterisk anywhere in it. The first three would pass on a sentence that still carried
// markup around part of it, and the fourth is the one that keeps the emphasis from moving back
// into the string.
import { render, screen } from "@testing-library/react";
import DeleteDiscountCodeModal from "../../apps/seller-ui/src/shared/components/modals/delete.discount-codes";

const renderModal = (publicName: string) =>
  render(<DeleteDiscountCodeModal discount={{ public_name: publicName }} onClose={jest.fn()} onConfirm={jest.fn()} />);

describe("the delete-discount-code confirmation", () => {
  it("reads as plain text, with the missing word and no markdown marks", () => {
    renderModal("Mizan probe");
    const sentence = screen.getByText(/Are you sure/i).textContent ?? "";

    // The word the sentence was missing.
    expect(sentence).toContain("Are you sure you want to delete Mizan probe?");
    // The joins, not only the words: the question and the warning are two sentences, and a break
    // in the layout is not a space in the text. Copying this paragraph or reading it aloud has to
    // give the same sentences the screen shows.
    expect(sentence).toContain("? Codes already shared will stop working.");
    expect(sentence).not.toMatch(/ {2}/);
    // The name, printed as the value it is. The stored value was checked when this was cut and it
    // carries no asterisks of its own, so nothing here needs to strip or escape it.
    expect(sentence).toContain("Mizan probe");
    // The clause, in words rather than in marks, and saying what actually happens: a code the
    // route deactivates stops working for the buyers it was already shared with.
    expect(sentence).toContain("Codes already shared will stop working.");
    expect(sentence).toContain("This cannot be undone.");
    // And nothing that only means something to a renderer this surface does not have.
    expect(sentence).not.toContain("*");
  });

  it("keeps the clause styled rather than only plain, so the warning still reads as one", () => {
    // The sibling confirmation (`delete.confirmation.modal.tsx`) prints this clause in red; this
    // modal does the same in the shade its dark panel needs. The assertion is on the rendered
    // element's class, because the point is that the emphasis survived the move out of markdown.
    renderModal("Mizan probe");
    expect(screen.getByText("This cannot be undone.").className).toContain("text-red-400");
  });
});
