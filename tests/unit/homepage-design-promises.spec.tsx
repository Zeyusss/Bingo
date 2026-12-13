/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

jest.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: [], isLoading: false }) }));
jest.mock("../../apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: { categories: [] } })) },
}));
jest.mock("../../apps/user-ui/src/shared/components/homepage/WhyHandmade", () => ({ __esModule: true, default: () => <section aria-label="Why handmade" /> }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/BestSellerProduct", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/CategoryGrid", () => ({ __esModule: true, default: () => <section aria-label="Shop categories" /> }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/BrandShowcase", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/HomeSlider", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/Blog", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/NewProducts", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/AboutSection", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/RecommendedProducts", () => ({ __esModule: true, default: () => null }));

import Home from "../../apps/user-ui/src/app/page";

it("keeps the shop sections without presenting the sample collection as inventory", async () => {
  const { container } = render(<Home />);
  await screen.findByRole("contentinfo");
  expect(screen.getByRole("region", { name: "Shop categories" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "Why handmade" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Product collections" })).toBeNull();
  expect(container.querySelector('img[src*="unsplash.com"]')).toBeNull();
});
