/**
 * @jest-environment jsdom
 */
// The seller's button for the close door.
//
// The route landed first, and a route with no button is a door on paper: the seller knew the cash
// never came and had nowhere to say so. Three states are pinned here, and the third is the one
// that keeps the card honest - an order that is not this shape draws nothing at all, rather than
// a section explaining a door that is not about this order.
import { render, screen, cleanup, fireEvent } from "@testing-library/react";

import UncollectedCodCloseCard from "../../apps/seller-ui/src/shared/components/uncollected-cod-close";

afterEach(cleanup);

describe("the seller's door for cash that never came", () => {
  it("offers the button, and keeps it shut until the reason says something", () => {
    const onClose = jest.fn();
    render(<UncollectedCodCloseCard answer={{ kind: "available" }} onClose={onClose} />);

    expect(screen.getByRole("heading").textContent).toBe("Cash that was never collected");
    const button = screen.getByRole("button", { name: /close this order/i });
    // The reason is the only record of what happened to the cash, so an empty one cannot be sent:
    // the route refuses it, and the button says so before the round trip.
    expect((button as HTMLButtonElement).disabled).toBe(true);

    const reason = screen.getByLabelText(/why are you closing it/i);
    fireEvent.change(reason, { target: { value: "   " } });
    expect((button as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(reason, { target: { value: "  The courier brought the cash back.  " } });
    expect((button as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(button);
    // Trimmed: the route stores what the person meant, not the spaces around it.
    expect(onClose).toHaveBeenCalledWith("The courier brought the cash back.");
  });

  it("says why the door is shut, in the route's words, and offers no control", () => {
    const message =
      "The courier's cash for this order was recorded on 10 Dec 2026, so it is waiting on the confirmation, not on the cash. It confirms itself when the window closes.";
    render(<UncollectedCodCloseCard answer={{ kind: "blocked", message }} onClose={jest.fn()} />);

    expect(screen.getByTestId("uncollected-cod-refusal").textContent).toContain(
      "recorded on 10 Dec 2026",
    );
    // The heading states the outcome, and the sentence says why. A heading claiming the cash was
    // never collected, over a sentence saying it was recorded, contradicts itself in two lines -
    // and that is the commonest blocked row there is.
    expect(screen.getByRole("heading").textContent).toBe("This order cannot be closed here");
    // A disabled button here would read as "you may not"; the truth is that there is nothing to
    // press, so the card says the sentence and stops.
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByLabelText(/why are you closing it/i)).toBeNull();
  });

  it("draws nothing at all for an order that is not this shape", () => {
    const { container } = render(
      <UncollectedCodCloseCard answer={{ kind: "not_this_shape" }} onClose={jest.fn()} />,
    );
    expect(container.innerHTML).toBe("");
  });
});
