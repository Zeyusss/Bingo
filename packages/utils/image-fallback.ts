// The picture a tile shows when its own picture will not load, and the handler that
// swaps it in at most once.
//
// Why the handler is not a one-liner: `src` is already the fallback whenever an item
// has no image at all, so a fallback that 404s feeds itself. Assigning to `src`
// re-requests the image even when the value is unchanged, so `onError` fired again,
// assigned again, and the page sent thousands of requests a second at one missing
// file: 1576 in 11 seconds on the buyer order page, 6710 in 8.6 seconds once the
// request aborted at the network layer. The file now exists in each app's public
// directory, which stops that for a missing product picture - but a product URL that
// 404s starts the same loop, because the fallback is assigned to an element that is
// not yet on it. So the rule is one rule: never assign the fallback to an element
// that is already showing it.
// Root-absolute, so the pathname the browser stores after the assignment is the same string
// this module compares. None of the three UIs sets basePath or assetPrefix today; if one ever
// does, this constant and the comparison both need the prefix and nothing would go red.
export const IMAGE_FALLBACK = "/placeholder.png";

// The path of a resolved image URL, so the guard works on what the browser stored:
// `img.src` is absolute even when the markup said "/placeholder.png".
const pathOf = (src: string): string => {
  try {
    return new URL(src, "http://localhost").pathname;
  } catch {
    return src;
  }
};

// Whether the element's resolved src is already the given fallback. The pathname comparison
// is what makes this hold: a bare `src === fallback` never matches once the browser has
// stored the absolute form, so it is the difference between a guard and an if statement.
export const resolvesTo = (src: string, fallback: string): boolean => pathOf(src) === pathOf(fallback);

export const isOnImageFallback = (src: string): boolean => resolvesTo(src, IMAGE_FALLBACK);

// The general form, for the assets that are not the product placeholder: one handler per
// fallback, built here rather than hand-rolled at each call site, so the path comparison
// cannot drift back into a string comparison in one file and not another.
export const onImageErrorTo =
  (fallback: string) =>
  (event: { currentTarget: { src: string } }): void => {
    const img = event.currentTarget;
    if (resolvesTo(img.src, fallback)) return;
    img.src = fallback;
  };

export const onImageError = onImageErrorTo(IMAGE_FALLBACK);
