import {
  isPiasterAmount,
  isPriceWithinCeiling,
  PIASTER_AMOUNT_MESSAGE,
  PRICE_CEILING_MESSAGE,
} from "./piaster-amount";
import { salePriceIsCleared } from "./sale-price";

// Checks for a product edit that need the stored product as well as the request.
// A request can send only one of the two prices, so each is compared with the
// value that will actually be stored. Returns an error message, or null when fine.
export function checkProductUpdate(
  body: any,
  existing: { regular_price: number; sale_price: number | null },
): string | null {
  const { title, tags, stock, regular_price, sale_price } = body;
  if (title !== undefined && (typeof title !== "string" || !title.trim() || title.length > 200)) {
    return "title must be 1 to 200 characters";
  }
  if (tags !== undefined && tags !== null && typeof tags !== "string" && !Array.isArray(tags)) {
    return "tags must be a list or a comma separated string";
  }
  if (stock !== undefined && parseInt(stock) > 1_000_000) {
    return "stock is too large";
  }
  // Each price is money, so it has to be payable in piasters. Checked on what the
  // request sends: a stored price is not re-judged by an edit that leaves it alone.
  if (regular_price && !isPiasterAmount(parseFloat(regular_price))) {
    return `regular_price ${PIASTER_AMOUNT_MESSAGE}`;
  }
  // Payable is not the same as plausible: a price the float carries but nobody could pay
  // overflows the cart's raw sum once quantity multiplies it. The ceiling is the arithmetic
  // one (see MAX_UNIT_PRICE_EGP), checked on what the request sends for the same reason the
  // piaster check is.
  if (regular_price && !isPriceWithinCeiling(parseFloat(regular_price))) {
    return `regular_price ${PRICE_CEILING_MESSAGE}`;
  }
  if (sale_price && !isPiasterAmount(parseFloat(sale_price))) {
    return `sale_price ${PIASTER_AMOUNT_MESSAGE}`;
  }
  if (sale_price && !isPriceWithinCeiling(parseFloat(sale_price))) {
    return `sale_price ${PRICE_CEILING_MESSAGE}`;
  }
  const regular = regular_price ? parseFloat(regular_price) : existing.regular_price;
  // A product with no discount stores its regular price as its sale price. If
  // the seller lowers the regular price and leaves the sale price alone, the
  // stored value follows the new regular price instead of blocking the edit as
  // "sale price above regular price".
  const storedSale = existing.sale_price;
  const hasNoDiscount =
    storedSale === null || storedSale === undefined || storedSale === existing.regular_price;
  // Row 928: an emptied field ends the sale, so what will be stored is the regular
  // price. Reading the cleared field as "keep the stored discount" would refuse the
  // edit the moment the seller also lowered the regular price below it, which is a
  // request that ends the sale and lowers the price in one save.
  const sale = salePriceIsCleared(sale_price)
    ? regular
    : sale_price
      ? parseFloat(sale_price)
      : hasNoDiscount
        ? regular
        : storedSale;
  if (sale !== null && sale !== undefined && Number.isFinite(sale) && sale > regular) {
    return "sale_price cannot exceed regular_price";
  }
  return null;
}
