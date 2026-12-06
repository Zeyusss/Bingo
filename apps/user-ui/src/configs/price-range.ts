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

// What the price ceiling should leave the range as.
//
// The listing pages write their filters into the URL from an effect that depends
// on the price range's identity, so a writer that hands back an equal-but-new
// array arms that effect for nothing. Row 287: on a bare /offers visit that was
// one of the two writers feeding a router.replace loop. An unchanged ceiling now
// hands back the array it was given.
export const rangeForCeiling = (range: number[], ceiling: number): number[] => {
  const untouched = range[0] === 0 && range[1] === PRICE_SLIDER_MAX;
  if (!untouched || range[1] === ceiling) return range;
  return [0, ceiling];
};
