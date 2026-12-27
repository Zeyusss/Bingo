/** @jest-environment jsdom */
// Row 893. The buyer's profile card said "Processing" for an order that had no
// delivery status, in the colour that invented state would get, and said nothing
// distinct for Packed because the colour function had no arm for it. This renders
// the page and asserts the word and the colour a buyer actually reads.
import { render, screen, cleanup, within } from "@testing-library/react";
import { orderReferenceOf } from "@packages/utils/order-number";

// The strip's bucket is the server's, from the same fold the list reads, so each row states
// the stage it is meant to be counted in rather than letting a fixture re-derive the rule -
// the rule itself is pinned in order-state-fold-reduce and in the list handler's spec.
const card = (
  id: string,
  deliveryStatus: string | null,
  orderNumber?: string,
  orderStage: "in_progress" | "completed" | "cancelled" = "in_progress",
) => ({
  id,
  ...(orderNumber ? { orderNumber } : {}),
  total: 500,
  createdAt: "2026-12-09T10:00:00.000Z",
  deliveryStatus,
  orderStage,
});

// The page shows three recent orders, so each case sets the list it needs.
let orders: any[] = [];
const withOrders = (list: any[]) => {
  orders = list;
};

jest.mock("@tanstack/react-query", () => ({
  // The page and its table now share one reader, so this stub answers the one key
  // that reader uses with the list itself rather than a whole response body.
  useQuery: ({ queryKey }: any) =>
    queryKey[0] === "user-orders" ? { data: orders, isLoading: false } : { data: { user: { name: "Zeyad" } } },
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
  useMutation: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => ({ get: () => null }),
}));
jest.mock("react-hook-form", () => ({
  useForm: () => ({
    register: jest.fn(),
    handleSubmit: (fn: any) => fn,
    reset: jest.fn(),
    setValue: jest.fn(),
    formState: { errors: {} },
  }),
}));
jest.mock("apps/user-ui/src/hooks/useRequiredAuth", () => ({
  __esModule: true,
  default: () => ({ user: { id: "u1", name: "Zeyad", email: "z@example.com" } }),
}));
jest.mock("apps/user-ui/src/store", () => ({
  useStore: Object.assign(() => ({ user: { id: "u1" }, clearSessionData: jest.fn() }), {
    getState: () => ({ clearSessionData: jest.fn() }),
  }),
}));
jest.mock("axios", () => ({ __esModule: true, default: { get: jest.fn(async () => ({ data: { orders } })), post: jest.fn() } }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: { orders } })), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
}));
jest.mock("apps/user-ui/src/shared/components/cards/quick-action.card", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/change-password", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/shippingAddress", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/tables/orders-table", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/profile/ProfilePictureUpload", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/profile/FollowingSection", () => ({ __esModule: true, default: () => null }));

import ProfilePage from "../../apps/user-ui/src/app/(routes)/profile/page";

const cardFor = (id: string) => {
  // The card names the order the way the screen does, through the shared helper: the short
  // number when the row carries one, the six-character fragment when it does not. This used
  // to look for the eight hex characters the card printed, which is the defect the card no
  // longer has.
  const order = orders.find((row) => row.id === id)!;
  const heading = screen.getByText(`Order ${orderReferenceOf(order)}`);
  const card = heading.closest("div.flex.items-center.gap-4")!.parentElement!;
  return within(card as HTMLElement);
};

beforeEach(() => {
  withOrders([
    card("order-packed", "Packed"),
    card("order-none", null),
    card("order-delivered", "Delivered"),
  ]);
});

afterEach(() => cleanup());

describe("the buyer's delivery word and colour", () => {
  it("names the order by its short number, and never by the hex", () => {
    // The card beside the orders table printed eight hex characters while the table printed
    // ORD-1042. One order, one name.
    withOrders([card("6512a1b2c3d4e5f60718293b", "Packed", "ORD-1042")]);
    render(<ProfilePage />);
    expect(screen.getByText("Order ORD-1042")).toBeTruthy();
    expect(screen.queryByText(/0718293b/)).toBeNull();
  });

  it("still names a row written before the numbers existed", () => {
    withOrders([card("6512a1b2c3d4e5f60718293b", "Packed")]);
    render(<ProfilePage />);
    // The fallback is the six-character fragment, not a blank heading.
    expect(screen.getByText("Order #18293B")).toBeTruthy();
  });
  it("says Packed for a packed order, in its own colour rather than the default grey", () => {
    render(<ProfilePage />);
    const badge = cardFor("order-packed").getByText("Packed");
    expect(badge.className).toContain("indigo");
  });

  it("does not invent a status for an order that has none", () => {
    render(<ProfilePage />);
    const badge = cardFor("order-none").getByText("Ordered");
    expect(badge.textContent).toBe("Ordered");
    expect(screen.queryByText("Processing")).toBeNull();
  });

  it("still says Delivered and Cancelled where the server said so", () => {
    withOrders([
      card("order-delivered", "Delivered"),
      card("order-cancelled", "Cancelled"),
      card("order-shipped", "Shipped"),
    ]);
    render(<ProfilePage />);
    expect(cardFor("order-delivered").getByText("Delivered").className).toContain("green");
    expect(cardFor("order-cancelled").getByText("Cancelled").className).toContain("red");
    expect(cardFor("order-shipped").getByText("Shipped").className).toContain("blue");
  });

  it("counts in-flight deliveries under the card's own name", () => {
    withOrders([
      card("order-packed", "Packed", undefined, "in_progress"),
      card("order-none", null, undefined, "in_progress"),
      card("order-delivered", "Delivered", undefined, "completed"),
    ]);
    render(<ProfilePage />);
    // Packed and the row with no status are in progress; Delivered is not.
    const label = screen.getByText("In progress");
    const tile = label.closest("div")!.parentElement!;
    expect(tile.textContent).toContain("2");
    expect(screen.queryByText("Processing")).toBeNull();
  });

  it("does not count a cancelled order as in progress", () => {
    withOrders([
      card("order-cancelled", "Cancelled", undefined, "cancelled"),
      card("order-packed", "Packed", undefined, "in_progress"),
      card("order-shipped", "Shipped", undefined, "in_progress"),
    ]);
    render(<ProfilePage />);
    const label = screen.getByText("In progress");
    const tile = label.closest("div")!.parentElement!;
    expect(tile.textContent).toContain("2");
  });

  it("says a status it does not know is not recognised, in grey, through the page", () => {
    withOrders([card("order-returned", "Returned")]);
    render(<ProfilePage />);
    const badge = cardFor("order-returned").getByText("Status not recognised");
    expect(String(badge.className).split(/\s+/)).toContain("bg-gray-100");
  });
});
