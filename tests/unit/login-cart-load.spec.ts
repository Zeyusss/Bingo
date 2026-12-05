// The login page's cart and wishlist loads, through the real store actions.
// These used to catch their own error and never rethrow, so the login page could
// not tell a failed load from an empty cart, and a load that answered late could
// overwrite a line the buyer added while it was in flight.

jest.mock("apps/user-ui/src/services/cartApi", () => ({ getCartItems: jest.fn(), addToCart: jest.fn() }));
jest.mock("apps/user-ui/src/services/wishlistApi", () => ({ getWishlistItems: jest.fn() }));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { error: jest.fn(), success: jest.fn(), loading: jest.fn(), dismiss: jest.fn() },
}));

const memory = new Map<string, string>();
(global as any).localStorage = {
  getItem: (key: string) => (memory.has(key) ? memory.get(key)! : null),
  setItem: (key: string, value: string) => memory.set(key, value),
  removeItem: (key: string) => memory.delete(key),
  clear: () => memory.clear(),
};

import { useStore } from "../../apps/user-ui/src/store";
import { afterLogin } from "../../apps/user-ui/src/utils/after-login";
import { pendingKeyOf } from "../../apps/user-ui/src/utils/cart-merge";
import * as cartApi from "../../apps/user-ui/src/services/cartApi";
import * as wishlistApi from "../../apps/user-ui/src/services/wishlistApi";

const getCartItems = cartApi.getCartItems as jest.Mock;
const addToCartApi = (cartApi as any).addToCart as jest.Mock;
const getWishlistItems = wishlistApi.getWishlistItems as jest.Mock;

const store = () => useStore.getState();
const buyer = { id: "u1" };

beforeEach(() => {
  jest.clearAllMocks();
  useStore.setState({ cart: [], wishlist: [], isLoadingCart: false, isLoadingWishlist: false });
  getWishlistItems.mockResolvedValue({ success: true, wishlist: [] });
});

it("rethrows a failed cart load so the caller can say so", async () => {
  const failure = new Error("cart service 429");
  getCartItems.mockRejectedValue(failure);

  await expect(store().loadCartFromBackend(buyer)).rejects.toBe(failure);
  expect(store().isLoadingCart).toBe(false);
});

it("hands the login page the failure instead of an empty cart", async () => {
  getCartItems.mockRejectedValue(new Error("cart service 429"));
  const visited: string[] = [];
  const failures: any[] = [];

  await afterLogin({
    user: buyer,
    navigate: (path) => visited.push(path),
    loadCart: store().loadCartFromBackend,
    loadWishlist: store().loadWishlistFromBackend,
    onLoadError: (failure) => failures.push(failure),
  });

  expect(visited).toEqual(["/"]);
  expect(failures).toHaveLength(1);
  expect(failures[0].cart).toBeInstanceOf(Error);
  expect(failures[0].wishlist).toBeNull();
  expect(typeof failures[0].retry).toBe("function");
});

it("covers the wishlist too when only the wishlist fails", async () => {
  getCartItems.mockResolvedValue({ success: true, cart: [] });
  getWishlistItems.mockRejectedValue(new Error("wishlist 500"));
  const failures: any[] = [];

  await afterLogin({
    user: buyer,
    navigate: () => {},
    loadCart: store().loadCartFromBackend,
    loadWishlist: store().loadWishlistFromBackend,
    onLoadError: (failure) => failures.push(failure),
  });

  expect(failures[0].cart).toBeNull();
  expect(failures[0].wishlist).toBeInstanceOf(Error);
});

it("navigates while the cart is still loading, and shows loading rather than an empty cart", async () => {
  let resolveCart: (value: any) => void = () => {};
  getCartItems.mockReturnValue(new Promise((resolve) => { resolveCart = resolve; }));
  const visited: string[] = [];

  const pending = afterLogin({
    user: buyer,
    navigate: (path) => visited.push(path),
    loadCart: store().loadCartFromBackend,
    loadWishlist: store().loadWishlistFromBackend,
  });

  await Promise.resolve();
  expect(visited).toEqual(["/"]);
  expect(store().isLoadingCart).toBe(true);

  resolveCart({ success: true, cart: [] });
  await pending;
  expect(store().isLoadingCart).toBe(false);
});

it("keeps a line the buyer added while the load was in flight", async () => {
  let resolveCart: (value: any) => void = () => {};
  getCartItems.mockReturnValue(new Promise((resolve) => { resolveCart = resolve; }));

  const loading = store().loadCartFromBackend(buyer);

  // The buyer reaches the shop and adds a tee while the load is pending.
  const added = { id: "p1", variantKey: "color=Red|size=M", quantity: 2, title: "Variant Tee" };
  useStore.setState({ cart: [added], addingToCartIds: [pendingKeyOf({ id: "p1", variantKey: "color=Red|size=M" })] });

  // The response is a snapshot taken before the add.
  resolveCart({ success: true, cart: [{ id: "p2", variantKey: "", quantity: 1, title: "Other" }] });
  await loading;

  const cart = store().cart;
  expect(cart.map((line: any) => line.id)).toEqual(["p2", "p1"]);
  expect(cart.find((line: any) => line.id === "p1")).toMatchObject({ quantity: 2 });
});

it("does not lower a quantity the buyer raised during the load", async () => {
  let resolveCart: (value: any) => void = () => {};
  getCartItems.mockReturnValue(new Promise((resolve) => { resolveCart = resolve; }));

  const line = { id: "p1", variantKey: "color=Red|size=M", quantity: 1, title: "Variant Tee" };
  useStore.setState({ cart: [line] });
  const loading = store().loadCartFromBackend(buyer);

  useStore.setState({
    cart: [{ ...line, quantity: 3 }],
    updatingQuantityIds: [pendingKeyOf({ id: "p1", variantKey: "color=Red|size=M" })],
  });
  resolveCart({ success: true, cart: [{ ...line, quantity: 1 }] });
  await loading;

  expect(store().cart).toHaveLength(1);
  expect(store().cart[0]).toMatchObject({ quantity: 3 });
});

it("lets the server's number win once no write is in flight", async () => {
  const line = { id: "p1", variantKey: "color=Red|size=M", quantity: 1, title: "Variant Tee" };
  useStore.setState({ cart: [line], updatingQuantityIds: [] });
  getCartItems.mockResolvedValue({ success: true, cart: [{ ...line, quantity: 1 }] });

  await store().loadCartFromBackend(buyer);

  expect(store().cart[0]).toMatchObject({ quantity: 1 });
});

it("drops a line the server no longer has when nothing is in flight for it", async () => {
  useStore.setState({
    cart: [{ id: "p9", variantKey: "", quantity: 2, title: "Gone" }],
    addingToCartIds: [],
    updatingQuantityIds: [],
  });
  getCartItems.mockResolvedValue({ success: true, cart: [] });

  await store().loadCartFromBackend(buyer);

  expect(store().cart).toEqual([]);
});

it("replaces rather than merges when the cart belongs to another buyer", async () => {
  useStore.setState({
    cart: [{ id: "p9", variantKey: "", quantity: 2, title: "Previous buyer's line" }],
    cartOwnerId: "someone-else",
  });
  getCartItems.mockResolvedValue({
    success: true,
    cart: [{ id: "p2", variantKey: "", quantity: 1, title: "Mine" }],
  });

  await store().loadCartFromBackend(buyer);

  expect(store().cart.map((line: any) => line.id)).toEqual(["p2"]);
  expect(store().cartOwnerId).toBe("u1");
});

it("keeps the buyer's lowered number while the write is in flight", async () => {
  let resolveCart: (value: any) => void = () => {};
  getCartItems.mockReturnValue(new Promise((resolve) => { resolveCart = resolve; }));
  const line = { id: "p1", variantKey: "color=Red|size=M", quantity: 1, title: "Variant Tee" };
  useStore.setState({
    cart: [line],
    updatingQuantityIds: [pendingKeyOf({ id: "p1", variantKey: "color=Red|size=M" })],
  });

  const loading = store().loadCartFromBackend(buyer);
  resolveCart({ success: true, cart: [{ ...line, quantity: 3 }] });
  await loading;

  expect(store().cart[0]).toMatchObject({ quantity: 1 });
});

it("does not persist a quantity write id across sessions", () => {
  const saved = JSON.parse(memory.get("store-storage") || "{}");
  const persisted = saved?.state ?? {};
  expect(persisted).not.toHaveProperty("updatingQuantityIds");
  expect(persisted).not.toHaveProperty("addingToCartIds");
});

it("records an add's pending id in the format the merge looks up", async () => {
  // A format mismatch here is silent: the merge simply does not recognise the
  // line as pending. This pins the id to the helper the merge uses.
  let resolveAdd: (value: any) => void = () => {};
  addToCartApi.mockReturnValue(new Promise((resolve) => { resolveAdd = resolve; }));

  const adding = store().addToCart(
    { id: "p1", title: "Variant Tee", price: 100, quantity: 1, selectedOptions: { color: "Red", size: "M" } } as any,
    buyer,
  );
  await Promise.resolve();

  expect(store().addingToCartIds).toEqual([
    pendingKeyOf({ id: "p1", variantKey: "color=Red|size=M" }),
  ]);

  resolveAdd({ success: true, cartItem: { id: "p1", variantKey: "color=Red|size=M" } });
  await adding;
  expect(store().addingToCartIds).toEqual([]);
});

it("keeps a line whose add is still in flight when a load answers without it", async () => {
  // The buyer has the line, adds it again (that write is in flight), and a load
  // answers with a snapshot taken before it. With a different key format on the
  // add path the merge does not see it as pending and drops the line.
  const line = { id: "p1", variantKey: "color=Red|size=M", quantity: 1, title: "Variant Tee" };
  useStore.setState({ cart: [line], cartOwnerId: "u1", addingToCartIds: [] });

  let resolveCart: (value: any) => void = () => {};
  let resolveAdd: (value: any) => void = () => {};
  getCartItems.mockReturnValue(new Promise((resolve) => { resolveCart = resolve; }));
  addToCartApi.mockReturnValue(new Promise((resolve) => { resolveAdd = resolve; }));

  const adding = store().addToCart(
    { id: "p1", title: "Variant Tee", price: 100, quantity: 1, selectedOptions: { color: "Red", size: "M" } } as any,
    buyer,
  );
  await Promise.resolve();

  const loading = store().loadCartFromBackend(buyer);
  resolveCart({ success: true, cart: [] });
  await loading;

  expect(store().cart.map((cartLine: any) => cartLine.id)).toEqual(["p1"]);

  resolveAdd({ success: true, cartItem: { id: "p1", variantKey: "color=Red|size=M" } });
  await adding;
  expect(store().cart.map((cartLine: any) => cartLine.id)).toEqual(["p1"]);
});
