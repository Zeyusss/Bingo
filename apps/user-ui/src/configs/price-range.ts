// The price slider used to stop at 1199, and every listing page sent that same
// ceiling to the API, so anything above 1199 EGP was invisible on /products,
// /offers, /todays-deals, /trending and the homepage category grid even though
// the server's own default range goes to 10000.
export const PRICE_SLIDER_MAX = 10000;
export const DEFAULT_PRICE_RANGE: [number, number] = [0, PRICE_SLIDER_MAX];
