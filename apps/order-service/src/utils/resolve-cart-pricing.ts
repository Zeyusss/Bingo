import { ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";

export interface CartLineInput {
  id: string;
  quantity?: number;
  selectedOptions?: Record<string, unknown>;
  personalizationData?: unknown;
}

export interface ResolvedCartLine {
  id: string;
  title: string;
  shopId: string;
  quantity: number;
  sale_price: number;
  regular_price: number;
  discount_codes: string[];
  selectedOptions: Record<string, unknown>;
  personalizationData: unknown;
}

function unitPrice(product: {
  sale_price: number | null;
  regular_price: number;
}): number {
  return product.sale_price ?? product.regular_price;
}

/** Replace client prices with DB prices; keep qty / options / personalization from request. */
export async function resolveCartFromDb(
  cartInput: CartLineInput[],
  opts: { skipStockCheck?: boolean } = {},
): Promise<{ cart: ResolvedCartLine[]; subtotal: number }> {
  if (!Array.isArray(cartInput) || cartInput.length === 0) {
    throw new ValidationError("Cart is empty or invalid.");
  }

  const productIds = [
    ...new Set(
      cartInput
        .map((item) => item?.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];

  if (productIds.length !== cartInput.length) {
    throw new ValidationError("Each cart item must include a valid product id.");
  }

  const products = await prisma.products.findMany({
    where: {
      id: { in: productIds },
      isDeleted: { not: true },
      status: "Active",
    },
    select: {
      id: true,
      title: true,
      shopId: true,
      stock: true,
      sale_price: true,
      regular_price: true,
      discount_codes: true,
    },
  });

  const productById = new Map(products.map((p) => [p.id, p]));
  const resolved: ResolvedCartLine[] = [];

  for (const item of cartInput) {
    const product = productById.get(item.id);
    if (!product) {
      throw new ValidationError(
        `Product ${item.id} is unavailable or does not exist.`,
      );
    }

    const quantity = Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw new ValidationError(`Invalid quantity for product ${product.title}.`);
    }
    if (!opts.skipStockCheck && product.stock < quantity) {
      throw new ValidationError(
        `Insufficient stock for ${product.title}. Only ${product.stock} available.`,
      );
    }

    const price = unitPrice(product);
    resolved.push({
      id: product.id,
      title: product.title,
      shopId: product.shopId,
      quantity,
      sale_price: price,
      regular_price: product.regular_price,
      discount_codes: product.discount_codes,
      selectedOptions:
        item.selectedOptions && typeof item.selectedOptions === "object"
          ? item.selectedOptions
          : {},
      personalizationData: item.personalizationData ?? null,
    });
  }

  const subtotal = resolved.reduce(
    (sum, line) => sum + line.quantity * line.sale_price,
    0,
  );

  return { cart: resolved, subtotal };
}

export function serializeCartForSessionCompare(cart: ResolvedCartLine[]): string {
  return JSON.stringify(
    cart
      .map((item) => ({
        id: item.id,
        quantity: item.quantity,
        sale_price: item.sale_price,
        shopId: item.shopId,
        selectedOptions: item.selectedOptions,
        personalizationData: item.personalizationData,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  );
}

export class PriceChangedError extends Error {
  constructor() {
    super(
      "Prices changed since checkout started. Review the cart and check out again.",
    );
    this.name = "PriceChangedError";
  }
}

/** Total the way createPaymentSession computes it from a subtotal + coupon. */
export function sessionTotalFromSubtotal(
  subtotal: number,
  coupon: { discountAmount?: number } | null,
): number {
  return coupon
    ? Math.max(
        0,
        Math.round((subtotal - Number(coupon.discountAmount ?? 0)) * 100) / 100,
      )
    : subtotal;
}

/**
 * Re-resolve the session cart against current DB prices and stock, and throw
 * PriceChangedError when the fresh total no longer matches the frozen session
 * total. A seller price edit between checkout start and payment must never
 * silently bill (or place) the order at the stale total.
 */
export async function revalidateSessionTotal(session: {
  cart: CartLineInput[];
  totalAmount: number;
  coupon?: { discountAmount?: number } | null;
}): Promise<void> {
  // The session already holds this stock as a reservation, so the raw
  // available count is smaller by design; only prices are re-checked here.
  const { subtotal } = await resolveCartFromDb(session.cart, {
    skipStockCheck: true,
  });
  const freshTotal = sessionTotalFromSubtotal(subtotal, session.coupon ?? null);
  if (Math.abs(freshTotal - Number(session.totalAmount)) > 0.01) {
    throw new PriceChangedError();
  }
}
