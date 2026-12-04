// The price slider used to stop at 1199, and every listing page sent that same
// ceiling to the API, so anything above 1199 EGP was invisible on /products,
// /offers, /todays-deals, /trending and the homepage category grid.
//
// A bigger constant would just hide the next expensive product, so the ceiling
// now comes from the catalogue itself (GET /product/api/price-ceiling). The
// constant below is only what the slider shows until that answer arrives, or
// when the catalogue is empty.
export const PRICE_SLIDER_MAX = 10000;
export const DEFAULT_PRICE_RANGE: [number, number] = [0, PRICE_SLIDER_MAX];

export const resolvePriceCeiling = (max?: number | null): number => {
  if (typeof max === "number" && Number.isFinite(max) && max > 0) {
    return Math.ceil(max);
  }
  return PRICE_SLIDER_MAX;
};
