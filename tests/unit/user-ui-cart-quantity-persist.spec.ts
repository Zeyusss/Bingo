// The cart quantity buttons now persist to the update endpoint. The buyer must
// never be left looking at a number the server refused: it goes back, with the
// server's reason.
jest.mock("../../apps/user-ui/src/services/cartApi", () => ({
  __esModule: true,
  updateCartItemQuantity: jest.fn(),
  removeFromCart: jest.fn(),
  addToCart: jest.fn(),
  getCartItems: jest.fn(),
}));

jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { error: jest.fn(), success: jest.fn() },
}));

jest.mock("../../apps/user-ui/src/utils/trackEvent", () => ({
  trackEvent: jest.fn().mockResolvedValue(undefined),
}));

import * as cartApi from "../../apps/user-ui/src/services/cartApi";
import toast from "react-hot-toast";
import { useStore } from "../../apps/user-ui/src/store";

const api = cartApi as unknown as { updateCartItemQuantity: jest.Mock };

const line = (variantKey: string, quantity: number, stock = 10) => ({
  id: "product-1",
  title: "Shirt",
  price: 50,
  image: "",
  shopId: "shop-1",
  stock,
  quantity,
  variantKey,
});

const cartOf = () => useStore.getState().cart as any[];
const user = { id: "user-1" };

beforeEach(() => {
  jest.clearAllMocks();
  useStore.setState({ cart: [line("size=M", 2), line("size=L", 5)] });
});

describe("cart quantity persistence", () => {
  it("sends the new quantity for that line, with its variant key", async () => {
    api.updateCartItemQuantity.mockResolvedValue({ success: true });

    await useStore
      .getState()
      .updateCartItemQuantity("product-1", 3, user, null, null, "size=M");

    expect(api.updateCartItemQuantity).toHaveBeenCalledWith(
      "product-1",
      3,
      "size=M",
    );
    expect(cartOf().find((item) => item.variantKey === "size=M").quantity).toBe(3);
    // The other size is a different line and must not move.
    expect(cartOf().find((item) => item.variantKey === "size=L").quantity).toBe(5);
  });

  it("shows the new number before the server answers", async () => {
    let release: (value: unknown) => void = () => {};
    api.updateCartItemQuantity.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    const pending = useStore
      .getState()
      .updateCartItemQuantity("product-1", 4, user, null, null, "size=M");

    // Optimistic: the button responded immediately.
    expect(cartOf().find((item) => item.variantKey === "size=M").quantity).toBe(4);

    release({ success: true });
    await pending;
    expect(cartOf().find((item) => item.variantKey === "size=M").quantity).toBe(4);
  });

  it("puts the old number back and says why when the server refuses", async () => {
    const refusal: any = new Error(
      "Only 2 more of this item can be added: the other lines in your cart already hold the rest",
    );
    refusal.status = 400;
    api.updateCartItemQuantity.mockRejectedValue(refusal);

    await useStore
      .getState()
      .updateCartItemQuantity("product-1", 9, user, null, null, "size=M");

    expect(cartOf().find((item) => item.variantKey === "size=M").quantity).toBe(2);
    expect(toast.error).toHaveBeenCalledWith(
      "Only 2 more of this item can be added: the other lines in your cart already hold the rest",
    );
  });

  it("puts the old number back on a network failure too", async () => {
    api.updateCartItemQuantity.mockRejectedValue(new Error("Network Error"));

    await useStore
      .getState()
      .updateCartItemQuantity("product-1", 6, user, null, null, "size=L");

    // Unknown is not accepted: the line returns to what the server last had.
    expect(cartOf().find((item) => item.variantKey === "size=L").quantity).toBe(5);
    expect(toast.error).toHaveBeenCalledWith("Network Error");
  });

  it("does not call the server when the number did not change", async () => {
    api.updateCartItemQuantity.mockResolvedValue({ success: true });

    await useStore
      .getState()
      .updateCartItemQuantity("product-1", 2, user, null, null, "size=M");

    expect(api.updateCartItemQuantity).not.toHaveBeenCalled();
  });

  it("keeps the newer number when an earlier click fails afterwards", async () => {
    let failFirst: (reason?: any) => void = () => {};
    api.updateCartItemQuantity
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          failFirst = reject;
        }),
      )
      .mockResolvedValueOnce({ success: true });

    const first = useStore
      .getState()
      .updateCartItemQuantity("product-1", 3, user, null, null, "size=M");
    const second = useStore
      .getState()
      .updateCartItemQuantity("product-1", 4, user, null, null, "size=M");
    await second;
    expect(cartOf().find((item) => item.variantKey === "size=M").quantity).toBe(4);

    failFirst(new Error("Network Error"));
    await first;

    // The server took 4, so the line stays on 4: the failed click was about a
    // number nobody is looking at any more.
    expect(cartOf().find((item) => item.variantKey === "size=M").quantity).toBe(4);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("rolls back to the number the earlier click landed when the newest click fails", async () => {
    api.updateCartItemQuantity
      .mockResolvedValueOnce({ success: true })
      .mockRejectedValueOnce(new Error("Network Error"));

    await useStore
      .getState()
      .updateCartItemQuantity("product-1", 3, user, null, null, "size=M");
    expect(cartOf().find((item) => item.variantKey === "size=M").quantity).toBe(3);

    await useStore
      .getState()
      .updateCartItemQuantity("product-1", 4, user, null, null, "size=M");

    // Back to the number the server did accept, not to the one before both clicks.
    expect(cartOf().find((item) => item.variantKey === "size=M").quantity).toBe(3);
    expect(toast.error).toHaveBeenCalledWith("Network Error");
  });

  it("moves only the option-less line when no variant key is given", async () => {
    useStore.setState({ cart: [line("", 2), line("size=M", 5)] });
    api.updateCartItemQuantity.mockResolvedValue({ success: true });

    await useStore
      .getState()
      .updateCartItemQuantity("product-1", 3, user, null, null);

    // The server updates the line with no variant key, so only that line moves.
    expect(api.updateCartItemQuantity).toHaveBeenCalledWith("product-1", 3, "");
    expect(cartOf().find((item) => item.variantKey === "").quantity).toBe(3);
    expect(cartOf().find((item) => item.variantKey === "size=M").quantity).toBe(5);
  });

  it("clamps to a known stock before sending", async () => {
    useStore.setState({ cart: [line("size=M", 2, 3)] });
    api.updateCartItemQuantity.mockResolvedValue({ success: true });

    await useStore
      .getState()
      .updateCartItemQuantity("product-1", 9, user, null, null, "size=M");

    expect(api.updateCartItemQuantity).toHaveBeenCalledWith(
      "product-1",
      3,
      "size=M",
    );
  });
});
