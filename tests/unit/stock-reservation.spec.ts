// Stock reservation: checkout holds stock for the session window.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { updateMany: jest.fn() },
  },
}));

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

import prisma from "@packages/libs/prisma";
import {
  releaseReservation,
  reserveCartStock,
  RESERVATION_MINUTES,
} from "../../apps/order-service/src/utils/stock-reservation";
import { ValidationError } from "@packages/error-handler";

const db = prisma as any;

beforeEach(() => {
  jest.clearAllMocks();
  db.products.updateMany.mockResolvedValue({ count: 1 });
});

describe("reserveCartStock", () => {
  it("moves each line's quantity from stock into reservedStock", async () => {
    const tx = db;
    await reserveCartStock(tx, [
      { id: "product-1", quantity: 2 },
      { id: "product-2", quantity: 1 },
    ]);

    expect(db.products.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: "product-1", stock: { gte: 2 } },
      data: { stock: { decrement: 2 }, reservedStock: { increment: 2 } },
    });
    expect(db.products.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: "product-2", stock: { gte: 1 } },
      data: { stock: { decrement: 1 }, reservedStock: { increment: 1 } },
    });
  });

  it("refuses the whole reservation when one line is short", async () => {
    db.products.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      reserveCartStock(db, [{ id: "product-1", quantity: 2 }]),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("releaseReservation", () => {
  it("hands reserved stock back to the shelf", async () => {
    await releaseReservation(
      [{ productId: "product-1", quantity: 2 }],
      "test release",
    );

    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: { id: "product-1", reservedStock: { gte: 2 } },
      data: { stock: { increment: 2 }, reservedStock: { decrement: 2 } },
    });
  });

  it("skips a line whose reservation is not there instead of failing", async () => {
    db.products.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      releaseReservation([{ productId: "product-1", quantity: 2 }], "test"),
    ).resolves.toBeUndefined();
  });

  it("keeps releasing the rest when one line errors", async () => {
    db.products.updateMany
      .mockRejectedValueOnce(new Error("db hiccup"))
      .mockResolvedValueOnce({ count: 1 });

    await releaseReservation(
      [
        { productId: "product-1", quantity: 2 },
        { productId: "product-2", quantity: 1 },
      ],
      "test",
    );

    expect(db.products.updateMany).toHaveBeenCalledTimes(2);
  });
});

describe("RESERVATION_MINUTES", () => {
  it("defaults to the 10-minute checkout window", () => {
    expect(RESERVATION_MINUTES).toBe(10);
  });
});
