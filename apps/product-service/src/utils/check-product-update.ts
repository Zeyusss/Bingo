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
  const regular = regular_price ? parseFloat(regular_price) : existing.regular_price;
  // A product with no discount stores its regular price as its sale price. If
  // the seller lowers the regular price and leaves the sale price alone, the
  // stored value follows the new regular price instead of blocking the edit as
  // "sale price above regular price".
  const storedSale = existing.sale_price;
  const hasNoDiscount =
    storedSale === null || storedSale === undefined || storedSale === existing.regular_price;
  const sale = sale_price
    ? parseFloat(sale_price)
    : hasNoDiscount
      ? regular
      : storedSale;
  if (sale !== null && sale !== undefined && Number.isFinite(sale) && sale > regular) {
    return "sale_price cannot exceed regular_price";
  }
  return null;
}
