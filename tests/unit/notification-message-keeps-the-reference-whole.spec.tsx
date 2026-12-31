/**
 * @jest-environment jsdom
 */
// The buyer's notice names the order, and the name is one phrase.
//
// The render that found this: at viewport 1180 the profile list's column is 418px and the line
// ended "…for order ORD-" with "1042 directly…" on the next. At 320, 360, 480 and 1100 the phrase
// broke between its two words instead. So the span covers "order ORD-1042" whole - holding only the
// number still lets the word fall to the line above at four of those widths, and holding neither
// splits the identifier.
import { render, cleanup } from "@testing-library/react";
import { NotificationMessage } from "../../apps/user-ui/src/shared/components/notifications/NotificationMessage";

const REFERENCE = "order ORD-1042";

const renderMessage = (message: string) =>
  render(<NotificationMessage message={message} className="text-sm" />);

afterEach(cleanup);

it("keeps the phrase, not only the number, in one piece", () => {
  const message = `The bank returned part of your payment for ${REFERENCE} directly, and we have closed the refund here without sending one.`;
  const { container } = renderMessage(message);

  const held = Array.from(container.querySelectorAll("span")).filter((span) =>
    (span.textContent ?? "").includes(REFERENCE),
  );
  expect(held).toHaveLength(1);
  expect(held[0].className).toContain("whitespace-nowrap");
  // The word travels with the number: a span holding only "ORD-1042" would pass a test that asked
  // for the number, and it is the case that shipped the wrong half.
  expect(held[0].textContent).toBe(REFERENCE);
});

it("holds the six-character fragment the same way, for a row with no number", () => {
  const { container } = renderMessage("The bank returned your payment for order #5F2B8C directly.");
  const held = Array.from(container.querySelectorAll("span")).filter((span) =>
    (span.textContent ?? "").startsWith("order #"),
  );
  expect(held).toHaveLength(1);
  expect(held[0].className).toContain("whitespace-nowrap");
});

it("renders the message it was given, character for character", () => {
  const message = `The bank returned part of your payment for ${REFERENCE} directly, and we have closed the refund here without sending one. The rest is between you and your bank: nothing further will be sent from here.`;
  const { container } = renderMessage(message);
  expect(container.textContent).toBe(message);
});

it("leaves a message with no reference alone", () => {
  const message = "Your refund was closed";
  const { container } = renderMessage(message);
  expect(container.querySelectorAll("span")).toHaveLength(0);
  expect(container.textContent).toBe(message);
});
