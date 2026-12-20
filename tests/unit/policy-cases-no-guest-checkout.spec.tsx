/**
 * @jest-environment jsdom
 */
// The cases policy told a buyer about a flow the product cannot produce.
//
// "If a buyer purchases an item using guest checkout, they'll have to register for an account on
// Bingo before opening a case" describes a checkout that does not exist: `guest` appears nowhere in
// `order-service/src`, `api-gateway/src` or `product-service/src`, so no order can carry the state
// the sentence is about. A policy page that describes a flow the product does not have is the
// defect, and rewriting the clause would keep the fiction - the sentence is replaced, not trimmed.
//
// The claim is now the one the product enforces: an account is needed to buy and to open a case.
jest.mock("next/navigation", () => ({
  usePathname: () => "/policies/cases",
}));

import { render, cleanup } from "@testing-library/react";
import CasesPolicy from "../../apps/user-ui/src/app/(routes)/policies/cases/page";

const ACCOUNT_SENTENCE = "A buyer needs a Bingo account to buy and to open a case.";

afterEach(cleanup);

it("says an account is needed to buy and to open a case", () => {
  const { container } = render(<CasesPolicy />);
  expect(container.textContent).toContain(ACCOUNT_SENTENCE);
});

it("does not describe a guest checkout the product cannot produce", () => {
  const { container } = render(<CasesPolicy />);
  expect(container.textContent).not.toMatch(/guest/i);
  // The fiction was not only the phrase: the old sentence made registering an account a step
  // *after* a purchase, which is the part that reads as a real flow.
  expect(container.textContent).not.toMatch(/before opening a case/i);
});

it("still says a buyer can use only one method of dispute resolution", () => {
  const { container } = render(<CasesPolicy />);
  expect(container.textContent).toContain("A buyer can only use one method of dispute resolution");
});
