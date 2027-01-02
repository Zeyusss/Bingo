import { ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { resolveCouponFromDb } from "./resolve-coupon";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";
import { resolveVariant } from "./variant-key";
import { cartTotalCeilingMessage, cartTotalOverCeiling, sumLineAmounts, toPiastres } from "./money";

export interface CartLineInput {
  id: string;
  quantity?: number;
  selectedOptions?: Record<string, unknown>;
  personalizationData?: unknown;
  /** Names one line of a product: "" when the product has no options. */
  variantKey?: string;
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
  /** "" when the product has no options, or when the client sent none. */
  variantKey: string;
}

function unitPrice(product: {
  sale_price: number | null;
  regular_price: number;
}): number {
  const sale = product.sale_price;
  if (sale === null || sale === undefined) return product.regular_price;
  // A sale price is a discount, never a surcharge. A product whose regular
  // price was lowered while an older sale price sat in the row would otherwise
  // charge the buyer more than the card shows, so the regular price caps it.
  return sale > product.regular_price ? product.regular_price : sale;
}

// Client-supplied per-line extras land in the order row and the Redis
// session verbatim, so they get a shape and a size cap. Without one a buyer
// could park up to the 5MB body limit on every line of every order.
const MAX_PERSONALIZATION_BYTES = 4096;

function boundedExtras(
  value: unknown,
  maxBytes: number,
  label: string,
): Record<string, unknown> {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(`${label} must be an object.`);
  }
  // Bytes, not characters. `String.length` counts UTF-16 code units, and this
  // shop takes Arabic text, where one character is two bytes and an emoji is
  // four: measuring characters let a line through at two to three times the
  // size the cap promises. The value is stored and sent as UTF-8 JSON.
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, "utf8") > maxBytes) {
    throw new ValidationError(`${label} is too large.`);
  }
  return value as Record<string, unknown>;
}

/** Replace client prices with DB prices; keep qty / options / personalization from request. */
export async function resolveCartFromDb(
  cartInput: CartLineInput[],
  opts: {
    skipStockCheck?: boolean;
    // Units this buyer already holds in the session they are replacing. They
    // are still theirs, so they count as available to them: without this a
    // re-checkout of the same cart fails on stock the buyer owns.
    ownHeld?: Map<string, number>;
  } = {},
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

  // One product can be several lines, one per variant (a shirt in M and L), so
  // uniqueness is per line: (productId, variantKey). Checking the product ids
  // alone rejected every two-size cart with "Each cart item must include a
  // valid product id", which named the wrong problem.
  const seenLines = new Set<string>();
  for (const item of cartInput) {
    if (!item || typeof item.id !== "string" || item.id.length === 0) {
      throw new ValidationError(
        "Each cart item must include a valid product id.",
      );
    }
  }

  const products = await prisma.products.findMany({
    where: withProductNotDeleted({
      id: { in: productIds },
      status: "Active",
    }),
    select: {
      id: true,
      title: true,
      shopId: true,
      stock: true,
      sale_price: true,
      regular_price: true,
      discount_codes: true,
      // Checkout takes the cart from the request body, so the options on it
      // are client text. They are checked against what the product actually
      // offers before any of it reaches the order line.
      sizes: true,
      colors: true,
      // The seller's rule that this line cannot be made without the buyer's
      // text. It used to be enforced by the storefront page alone.
      personalizationEnabled: true,
      personalizationRequired: true,
    },
  });

  const productById = new Map(products.map((p) => [p.id, p]));
  const resolved: ResolvedCartLine[] = [];
  const requestedByProduct = new Map<string, number>();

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
    // Stock is one pool per product, so the check is against the total this
    // cart asks for, not per line. Checking line by line let two lines of the
    // same product pass a stock that only covers one of them.
    requestedByProduct.set(
      product.id,
      (requestedByProduct.get(product.id) ?? 0) + quantity,
    );

    // The key is rebuilt from the buyer's options and checked against the
    // product's sizes and colors, never taken from the request. An option that
    // does not validate stops the checkout with the cart's own message rather
    // than dropping to an option-less line: an order for a size the buyer did
    // pick, recorded as no size at all, ships the wrong thing and the seller
    // cannot see it. A product with no options and none sent is valid and gets
    // the key "", which is also what every cart line written before variants
    // existed carries.
    const variant = resolveVariant(product, item.selectedOptions);
    if (!variant.ok) {
      throw new ValidationError(variant.message);
    }
    const variantKey = variant.key;
    const selectedOptions = variant.options;
    if (seenLines.has(`${product.id}|${variantKey}`)) {
      throw new ValidationError(
        "The same item is in the cart twice. Refresh the cart and try again.",
      );
    }
    seenLines.add(`${product.id}|${variantKey}`);

    // A line whose product requires personalization and carries none is refused
    // here, not just on the storefront page: a retry, a stale tab or a script
    // goes around the page, and the order would land paid with nothing the seller
    // can make. The text is what the page sends as personalizationData.text,
    // trimmed, as the page checks it. A product that does not offer
    // personalization (enabled off) gives the buyer nowhere to type, so the
    // requirement only binds when it is on.
    if (
      product.personalizationEnabled &&
      product.personalizationRequired
    ) {
      const text = (item.personalizationData as { text?: unknown } | null | undefined)?.text;
      if (typeof text !== "string" || text.trim().length === 0) {
        throw new PersonalizationRequiredError(
          `${product.title} needs your personalization details before you can order it.`,
        );
      }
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
      selectedOptions,
      personalizationData: item.personalizationData == null
        ? null
        : boundedExtras(
            item.personalizationData,
            MAX_PERSONALIZATION_BYTES,
            "personalizationData",
          ),
      variantKey,
    });
  }

  if (!opts.skipStockCheck) {
    for (const [productId, requested] of requestedByProduct) {
      const product = productById.get(productId)!;
      // Units this buyer already holds in the session they are replacing are
      // still theirs, so they count as available: without this a re-checkout
      // of the same cart fails on stock the buyer owns.
      const available = product.stock + (opts.ownHeld?.get(productId) ?? 0);
      if (available < requested) {
        throw new ValidationError(
          `Insufficient stock for ${product.title}. Only ${available} available.`,
        );
      }
    }
  }

  // The raw sum, unrounded: the session total rounds it once (row 500), and the
  // order rows round the same sums per shop, so the rounding stays with the site
  // that knows which of the two it is.
  const subtotal = sumLineAmounts(resolved);
  // The ceiling is checked where the subtotal is summed, before anything converts it to piastres:
  // past 2^53 piastres the rounding stops being exact and the total is a few piastres off, which is
  // still a plausible number. A refusal here is the only direction that cannot charge for goods the
  // total does not describe.
  if (cartTotalOverCeiling(subtotal)) {
    throw new ValidationError(cartTotalCeilingMessage());
  }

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
        // personalizationData is in this comparison on purpose, and it is what
        // makes the 409 at the confirm step escapable: the buyer adds the text on
        // the product page, the cart stops comparing equal to the stored session,
        // and the stale session is replaced rather than reused. Drop this field
        // and the refusal becomes a loop - the old session is reused with the old
        // cart and confirm refuses forever.
        personalizationData: item.personalizationData,
        // A cart stored before variants existed has no variantKey, and it has
        // to compare equal to itself on the next call: an absent key and ""
        // are the same line.
        variantKey: item.variantKey ?? "",
      }))
      // Two lines of one product are told apart by their key, and the order of
      // two such lines must not depend on which one the client sent first.
      .sort((a, b) =>
        a.id === b.id
          ? a.variantKey.localeCompare(b.variantKey)
          : a.id.localeCompare(b.id),
      ),
  );
}

export class PriceChangedError extends Error {
  constructor(message?: string) {
    super(
      message ??
        "Prices changed since checkout started. Review the cart and check out again.",
    );
    this.name = "PriceChangedError";
  }
}

/**
 * A line whose product requires personalization and carries none. It is a
 * ValidationError, so the first step - creating a session - answers 400 and the
 * buyer is told before anything is charged.
 */
export class PersonalizationRequiredError extends ValidationError {
  constructor(message: string) {
    super(message);
    this.name = "PersonalizationRequiredError";
  }
}

/**
 * The same fact at the last step, where the session already exists and holds its
 * stock. A seller who makes the field required after the buyer started must not
 * get the order through, but the buyer cannot be sent back to a checkout that no
 * longer exists either: this is a 409, and the buyer returns to the cart, adds
 * the text, and checks out again.
 */
export class PersonalizationRequiredAtConfirmError extends Error {
  constructor(message?: string) {
    super(
      message ??
        "An item in this cart needs personalization details the seller now requires. Add them on the product page and check out again.",
    );
    this.name = "PersonalizationRequiredAtConfirmError";
  }
}

/** Total the way createPaymentSession computes it from a subtotal + coupon. */
export function sessionTotalFromSubtotal(
  subtotal: number,
  coupon: { discountAmount?: number } | null,
): number {
  // A piaster amount on both paths, not just the coupon one. The subtotal is a
  // sum of quantity x sale_price and most prices are not representable in binary
  // floating point - 9.95 x 3 is 29.849999999999998 - so rounding only when a
  // coupon existed made the session total money on one path and a float sum on
  // the other. The order rows are not written from this number: payment.ts rounds
  // each shop's total itself, from the same raw sums. The session total and the
  // order rows are two roundings of those sums, not one derived from the other
  // (row 500).
  const total = coupon
    ? Math.max(0, subtotal - Number(coupon.discountAmount ?? 0))
    : subtotal;
  // The same ceiling, at the other door: a session priced from a cart that grew past it after the
  // page was drawn must refuse here rather than convert a subtotal nothing can price exactly. Both
  // readers take the figure and the sentence from money.ts, so the two doors cannot drift.
  if (cartTotalOverCeiling(total)) {
    throw new ValidationError(cartTotalCeilingMessage());
  }
  return toPiastres(total);
}

/**
 * Re-resolve the session cart against current DB prices and stock, and throw
 * PriceChangedError when the fresh total no longer matches the frozen session
 * total. A seller price edit between checkout start and payment must never
 * silently bill (or place) the order at the stale total.
 */
export async function revalidateSessionTotal(
  session: {
    cart: CartLineInput[];
    totalAmount: number;
    coupon?: { code?: string; discountAmount?: number } | null;
  },
  // sessionId is the checkout being re-priced. Its own coupon claim is a use
  // the buyer already holds, and the re-check must not read it as a second one.
  options?: { userId?: string; sessionId?: string },
): Promise<void> {
  // The session already holds this stock as a reservation, so the raw
  // available count is smaller by design; only prices and the personalization
  // rule are re-checked here.
  //
  // Personalization is checked here rather than skipped: the seller can make the
  // field required between the session being created and the buyer confirming,
  // and the last step is the one that has to stop it. The refusal is a 409, not
  // the 400 the first step answers, because this session already exists and holds
  // its stock: the buyer goes back to the cart, adds the text, and checks out
  // again.
  let resolvedCart: ResolvedCartLine[];
  let subtotal: number;
  try {
    ({ cart: resolvedCart, subtotal } = await resolveCartFromDb(session.cart, {
      skipStockCheck: true,
    }));
  } catch (error) {
    if (error instanceof PersonalizationRequiredError) {
      throw new PersonalizationRequiredAtConfirmError(
        `${error.message} Add them on the product page and check out again.`,
      );
    }
    throw error;
  }

  // The discount was frozen when the session was created. A code deleted,
  // expired or used up since then must not still come off the bill, so the code
  // is read again and the fresh amount is what the total is checked against.
  // The buyer restarts checkout instead of paying a total we no longer honour.
  let coupon: { discountAmount?: number } | null = session.coupon ?? null;
  const code = typeof session.coupon?.code === "string" ? session.coupon.code.trim() : "";
  if (code) {
    let freshDiscount: number;
    try {
      const fresh = await resolveCouponFromDb(code, resolvedCart, options?.userId, {
        ownSessions: options?.sessionId ? [options.sessionId] : [],
      });
      freshDiscount = fresh.discountAmount;
    } catch (error) {
      if (error instanceof ValidationError) {
        throw new PriceChangedError(
          `This coupon is no longer valid: ${error.message} Remove it and check out again.`,
        );
      }
      throw error;
    }
    coupon = { discountAmount: freshDiscount };
  }

  // Delivery is part of what the buyer is charged, so it is part of what the total is checked
  // against - otherwise every order that carries a delivery fee would fail this comparison and
  // refuse a checkout nobody had mispriced. The figure is the one stored on the session when it was
  // created, not a fresh read of the zone table: the buyer was quoted that number, and an admin
  // editing a zone mid-checkout must not re-price a session that is already on the payment page.
  // The order keeps the same figure for the same reason (see the columns on `orders`).
  const shippingTotalMinor = (() => {
    const raw = Number((session as any).shippingTotalMinor ?? 0);
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
  })();
  // Piasters into pounds, the same division the session applied when it stored the total - and the
  // second place that divides it, not the only one: `payment.ts` divides `shippingTotalMinor` when it
  // writes the session this compares against. Two divisions of one figure agree only while both are
  // this expression, so a change to either is a change to the comparison.
  const freshTotal = sessionTotalFromSubtotal(subtotal, coupon) + shippingTotalMinor / 100;
  if (Math.abs(freshTotal - Number(session.totalAmount)) > 0.01) {
    throw new PriceChangedError();
  }
}
