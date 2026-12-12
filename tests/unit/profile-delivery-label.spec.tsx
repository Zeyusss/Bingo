/** @jest-environment jsdom */
// Row 893. The buyer's profile card said "Processing" for an order that had no
// delivery status, in the colour that invented state would get, and said nothing
// distinct for Packed because the colour function had no arm for it. This renders
// the page and asserts the word and the colour a buyer actually reads.
import { render, screen, cleanup, within } from "@testing-library/react";

const card = (id: string, deliveryStatus: string | null) => ({
  id,
  total: 500,
  createdAt: "2026-12-09T10:00:00.000Z",
  deliveryStatus,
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
  const heading = screen.getByText(new RegExp(`Order #${id.slice(-8)}`));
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
      card("order-packed", "Packed"),
      card("order-none", null),
      card("order-delivered", "Delivered"),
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
      card("order-cancelled", "Cancelled"),
      card("order-packed", "Packed"),
      card("order-shipped", "Shipped"),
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
    expect(badge.className).toContain("bg-gray-100");
  });
});
