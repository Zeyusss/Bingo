// The window maths is pure, but the module it lives in also builds a Prisma
// client at import time.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { products: { updateMany: jest.fn() } },
}));

import {
  MAX_CHECKOUT_MS,
  RESERVATION_MS,
  remainingCheckoutMs,
} from "../../apps/order-service/src/utils/stock-reservation";

// A live checkout slides its stock hold forward on every read, but only up to
// the cap. These are the numbers the cron and the payment step both depend on.
describe("remainingCheckoutMs", () => {
  it("starts as a full reservation window", () => {
    expect(remainingCheckoutMs(1_000_000, 1_000_000)).toBe(RESERVATION_MS);
  });

  it("slides forward while the buyer is still on the page", () => {
    // Read again half a window later: the hold is renewed, not half spent.
    expect(remainingCheckoutMs(1_000_000, 1_000_000 + RESERVATION_MS / 2)).toBe(
      RESERVATION_MS,
    );
  });

  it("shrinks once the cap is close", () => {
    const startedAt = 1_000_000;
    const now = startedAt + MAX_CHECKOUT_MS - RESERVATION_MS / 2;

    expect(remainingCheckoutMs(startedAt, now)).toBe(RESERVATION_MS / 2);
  });

  it("reaches zero at the cap and never goes negative", () => {
    const startedAt = 1_000_000;

    expect(remainingCheckoutMs(startedAt, startedAt + MAX_CHECKOUT_MS)).toBe(0);
    expect(remainingCheckoutMs(startedAt, startedAt + MAX_CHECKOUT_MS + 60_000)).toBe(0);
  });

  it("caps the window above the base reservation", () => {
    expect(MAX_CHECKOUT_MS).toBeGreaterThanOrEqual(RESERVATION_MS);
  });
});
