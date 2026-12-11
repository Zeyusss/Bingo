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
