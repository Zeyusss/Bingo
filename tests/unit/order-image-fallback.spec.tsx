/**
 * @jest-environment jsdom
 */
// Every order page that shows a product tile falls back to the same file, through the
// same handler. This renders each page with an item and counts how many times the
// handler assigns to `src`, because that count is what separates the fix from the bug:
// the broken version also ends up showing the fallback - it just asks the server for it
// again on every 404, thousands of times a second.
import React from "react";
import { render, waitFor, cleanup, fireEvent } from "@testing-library/react";

let currentOrder: any = null;
const respond = () => Promise.resolve({ data: { order: currentOrder } });

jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(() => respond()), post: jest.fn(() => respond()), put: jest.fn(() => respond()) },
}));
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(() => respond()), post: jest.fn(() => respond()), put: jest.fn(() => respond()) },
}));
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(() => respond()), post: jest.fn(() => respond()), put: jest.fn(() => respond()) },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1", orderId: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import UserOrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import SellerOrderPage from "../../apps/seller-ui/src/app/(routes)/order/[id]/page";
import AdminOrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

afterEach(cleanup);

const order = (images: { url: string }[]) => ({
  id: "o1",
  status: "Paid",
  paymentStatus: "Paid",
  paymentMethod: "card",
  deliveryStatus: "Ordered",
  total: 100,
  createdAt: "2026-12-01T10:00:00Z",
  items: [
    { productId: "p1", quantity: 1, price: 100, product: { title: "Kettle", images } },
  ],
});

// Count assignments to `src`, not its value: the unguarded handler assigns the same
// fallback back to the element, so the value never changes even though the request
// fires again.
const countSrcAssignments = (img: HTMLImageElement) => {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src")!;
  let assignments = 0;
  Object.defineProperty(img, "src", {
    configurable: true,
    get() {
      return descriptor.get!.call(img);
    },
    set(value: string) {
      assignments += 1;
      descriptor.set!.call(img, value);
    },
  });
  return () => assignments;
};

const findTile = async () => {
  let tile: HTMLImageElement | null = null;
  await waitFor(() => {
    tile = document.querySelector('img[alt="Kettle"]') as HTMLImageElement | null;
    if (!tile) throw new Error("no product tile yet");
  });
  return tile!;
};

const pages: [string, React.ComponentType][] = [
  ["buyer order page", UserOrderPage as React.ComponentType],
  ["seller order page", SellerOrderPage as React.ComponentType],
  ["admin order page", AdminOrderPage as React.ComponentType],
];

describe.each(pages)("%s", (_name, Page) => {
  it("asks for the fallback once, not again on every failure", async () => {
    currentOrder = order([]);
    render(React.createElement(Page));
    const tile = await findTile();
    const assignments = countSrcAssignments(tile);

    // The tile with no image is already on the fallback, and that file 404s for anyone
    // running without the public directory: the old handler re-requested it forever.
    fireEvent.error(tile);
    fireEvent.error(tile);
    fireEvent.error(tile);

    expect(assignments()).toBe(0);
  });

  it("swaps a broken product image for the fallback, then stops", async () => {
    currentOrder = order([{ url: "https://cdn.example.test/products/gone.png" }]);
    render(React.createElement(Page));
    const tile = await findTile();
    const assignments = countSrcAssignments(tile);

    fireEvent.error(tile);
    expect(assignments()).toBe(1);
    expect(tile.getAttribute("src")).toBe("/placeholder.png");

    fireEvent.error(tile);
    expect(assignments()).toBe(1);
  });
});
