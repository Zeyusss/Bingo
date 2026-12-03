jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn() },
}));
// Avatar URLs must live under the configured ImageKit endpoint.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("../../apps/auth-service/src/controllers/auth/shared", () => ({ logger: {} }));
import { isOwnImageUrl } from "../../apps/auth-service/src/controllers/auth/profile";

const ep = "https://ik.imagekit.io/shop";
it("accepts a URL under the endpoint", () => {
  expect(isOwnImageUrl(`${ep}/user_profiles/a.webp`, ep)).toBe(true);
  expect(isOwnImageUrl(`${ep}/a.webp`, `${ep}/`)).toBe(true);
});
it("refuses other hosts, look-alikes and non-strings", () => {
  expect(isOwnImageUrl("https://evil.example/a.png", ep)).toBe(false);
  expect(isOwnImageUrl(`${ep}.evil.example/a.png`, ep)).toBe(false);
  expect(isOwnImageUrl({ x: 1 }, ep)).toBe(false);
});
it("refuses everything when no endpoint is configured (fail closed)", () => {
  expect(isOwnImageUrl("https://x/a.png", "")).toBe(false);
});
