// The image fallback is a file that exists and a handler that cannot feed itself.
//
// The defect this pins: `src` was already "/placeholder.png" whenever an item had no
// image, and that file was not in the tree. onError assigned the same value back to
// `src`, assigning a `src` re-requests it even when the value is unchanged, and the
// next 404 fired the next onError. Measured on the running stack before the fix: 1576
// requests in 11 seconds on the buyer order page, 6710 in 8.6 seconds once the request
// aborted at the network layer. A test that only asserts "the fallback is on screen"
// passes both before and after the fix, because the loop ends on the fallback too. So
// these cases count assignments instead.
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  IMAGE_FALLBACK,
  isOnImageFallback,
  onImageError,
  onImageErrorTo,
  resolvesTo,
} from "../../packages/utils/image-fallback";

const root = join(__dirname, "..", "..");

it("is a path that exists in every app that uses it", () => {
  expect(IMAGE_FALLBACK).toBe("/placeholder.png");
  for (const app of ["user-ui", "seller-ui", "admin-ui"]) {
    expect(existsSync(join(root, "apps", app, "public", IMAGE_FALLBACK))).toBe(true);
  }
});

it("does not reassign the fallback to an element already showing it", () => {
  // The browser stores an absolute URL even when the markup said "/placeholder.png".
  const img = { src: "http://localhost:3000/placeholder.png" };
  expect(isOnImageFallback(img.src)).toBe(true);
  onImageError({ currentTarget: img });
  expect(img.src).toBe("http://localhost:3000/placeholder.png");
});

it("swaps a product image that failed for the fallback", () => {
  const img = { src: "https://cdn.example.test/products/gone.png" };
  onImageError({ currentTarget: img });
  expect(img.src).toBe(IMAGE_FALLBACK);
});

it("stops after the swap, even if the fallback itself fails", () => {
  const img = { src: "https://cdn.example.test/products/gone.png" };
  onImageError({ currentTarget: img });
  const afterFirst = img.src;
  onImageError({ currentTarget: img });
  onImageError({ currentTarget: img });
  expect(img.src).toBe(afterFirst);
  expect(img.src).toBe(IMAGE_FALLBACK);
});

// The general form, for the assets that are not the product placeholder. Same rule, and the
// same trap: a bare `src === fallback` reds these too, so the case that proves URL resolution
// is the one whose stored src is absolute and whose pathname is the fallback.
describe("a fallback that is not the product placeholder", () => {
  const PROFILE = "/assets/HomeSlider/profile.webp";
  const onProfileError = onImageErrorTo(PROFILE);

  it("holds when the browser has stored the fallback in its absolute form", () => {
    const img = { src: "http://localhost:3000/assets/HomeSlider/profile.webp" };
    expect(img.src === PROFILE).toBe(false);
    expect(resolvesTo(img.src, PROFILE)).toBe(true);
    onProfileError({ currentTarget: img });
    expect(img.src).toBe("http://localhost:3000/assets/HomeSlider/profile.webp");
  });

  it("holds on any origin, because the comparison is the path", () => {
    const img = { src: "https://shop.example.test/assets/HomeSlider/profile.webp" };
    onProfileError({ currentTarget: img });
    expect(img.src).toBe("https://shop.example.test/assets/HomeSlider/profile.webp");
  });

  it("swaps a broken avatar for its own fallback, once", () => {
    const img = { src: "https://cdn.example.test/avatars/gone.webp" };
    onProfileError({ currentTarget: img });
    expect(img.src).toBe(PROFILE);
    const afterFirst = img.src;
    onProfileError({ currentTarget: img });
    onProfileError({ currentTarget: img });
    expect(img.src).toBe(afterFirst);
  });

  it("does not confuse one fallback for another", () => {
    expect(resolvesTo("http://localhost:3000/placeholder.png", PROFILE)).toBe(false);
    const img = { src: "http://localhost:3000/placeholder.png" };
    onProfileError({ currentTarget: img });
    expect(img.src).toBe(PROFILE);
  });
});
