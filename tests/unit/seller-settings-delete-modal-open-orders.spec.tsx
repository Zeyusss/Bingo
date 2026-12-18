/**
 * @jest-environment jsdom
 */
// The delete-shop modal never said a shop with open orders cannot be deleted, so a seller read what
// would be deleted and what would be kept, picked a date, typed the confirmation, and only then met
// the server's refusal as a toast - the shop untouched, the date wasted, the confirmation spent.
//
// The page holds no open-order count: `useSeller` answers the seller record and nothing about
// orders, and this screen reads no order query. So the modal cannot say "this shop has 85 open
// orders"; what it can say, before the seller commits to anything, is the rule the refusal enforces.
// That is the cut: the sentence, placed where the seller reads it before choosing a date, in the
// server's own words rather than a paraphrase that could drift from the refusal.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
}));
jest.mock("react-hot-toast", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock("apps/seller-ui/src/utils/error-toast", () => ({
  toastErrorOnce: jest.fn(),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/settings",
}));
jest.mock("apps/seller-ui/src/hooks/useSeller", () => ({
  __esModule: true,
  default: () => ({ seller: { id: "shop-1", name: "Nile Crafts" }, isLoading: false }),
}));

import React from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import SettingsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/settings/page";

// This is NOT the route's sentence and must not be made into it.
//
// shop.ts:57 says "This shop still has open orders. Deliver or cancel them before deleting the
// shop." - a fact, because the route has just checked. This modal cannot check: useSeller reads no
// order query, so the page knows nothing about this shop's orders. What it can say before the
// seller spends a date and a typed confirmation is the rule that will apply if it applies.
//
// Two sentences, two jobs, and they can drift - so the authority is stated: when the route refuses,
// its sentence is the one to believe, because it is the one that knows. This line only ever says
// what will happen, never what has.
const OPEN_ORDERS_SENTENCE =
  "A shop with open orders cannot be deleted. If yours still has any, deliver or cancel them before the date you choose.";

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(SettingsPage)),
  );
};

afterEach(cleanup);

it("says a shop with open orders cannot be deleted before the seller picks a date", () => {
  renderPage();
  fireEvent.click(screen.getByRole("button", { name: "Delete Shop" }));

  expect(screen.getByText("Schedule Shop Deletion")).toBeTruthy();
  const sentence = screen.getByText(OPEN_ORDERS_SENTENCE);
  // Before the date field, not after it: the seller has to read this before choosing a date, which
  // is the whole defect - the server's refusal was the first time they heard it.
  const dateField = document.querySelector('input[type="date"]') as HTMLElement;
  expect(dateField).toBeTruthy();
  expect(sentence.compareDocumentPosition(dateField) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("keeps the sentence off the page until the modal is opened", () => {
  renderPage();
  expect(screen.queryByText(OPEN_ORDERS_SENTENCE)).toBeNull();
});
