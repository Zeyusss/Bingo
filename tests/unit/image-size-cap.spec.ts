// The shared image check caps the payload so a huge upload dies early.
import { isValidImageBase64 } from "../../packages/libs/validation/validateImageBase64";

// minimal JPEG header, then padding
const jpeg = (size: number) => "/9j/" + "A".repeat(size);

it("accepts a normal image", () => {
  expect(isValidImageBase64(jpeg(1000))).toBe(true);
});

it("rejects an oversized payload", () => {
  expect(isValidImageBase64(jpeg(7 * 1024 * 1024))).toBe(false);
});

it("rejects non-images and junk as before", () => {
  expect(isValidImageBase64("")).toBe(false);
  expect(isValidImageBase64("aGVsbG8gd29ybGQ=")).toBe(false);
});
