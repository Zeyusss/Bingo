/** @jest-environment jsdom */
// The floating cart's count badge is the same fixed pill as the unread badges, one size up: a
// 24x24 box with overflow visible, printing "99+" for a hundred items. Measured in Chrome against
// the compiled stylesheet: at three digits the text needs 25.3px in that 24px box and the pill read
// scrollWidth 25 against clientWidth 24, spilling a pixel. A hundred items in a cart is not exotic.
import { render, cleanup } from "@testing-library/react";

const items: { quantity: number }[] = [];
jest.mock("apps/user-ui/src/hooks/useUser", () => ({
  __esModule: true,
  default: () => ({ user: { id: "buyer-1" }, isLoading: false }),
}));
jest.mock("apps/user-ui/src/store", () => ({
  useStore: () => ({
    getAuthenticatedCart: () => items,
    isLoadingCart: false,
  }),
}));

import FloatingCartButton from "../../apps/user-ui/src/shared/components/cart/FloatingCartButton";

const badge = (container: HTMLElement) =>
  container.querySelector('[data-testid="cart-count-badge"]') as HTMLElement;

beforeEach(() => {
  items.length = 0;
});
afterEach(cleanup);

describe("the floating cart's count badge", () => {
  it("sizes to its content, so a hundred items still fit the pill", () => {
    items.push({ quantity: 100 });
    const { container } = render(<FloatingCartButton onClick={() => {}} />);

    const pill = badge(container);
    expect(pill).not.toBeNull();
    expect((pill.textContent || "").trim()).toBe("99+");
    const tokens = pill.className.split(/\s+/);
    expect(tokens).toContain("min-w-6");
    expect(tokens).toContain("px-0.5");
    expect(tokens).toContain("h-6");
    // The fixed width is what the three-digit string could not fit.
    expect(tokens).not.toContain("w-6");
  });

  it("keeps a two-digit count on the same 24px pill", () => {
    items.push({ quantity: 12 });
    const { container } = render(<FloatingCartButton onClick={() => {}} />);
    const pill = badge(container);
    expect((pill.textContent || "").trim()).toBe("12");
  });
});
