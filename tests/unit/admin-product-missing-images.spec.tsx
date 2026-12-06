import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("@/utils/format-currency", () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"), { virtual: true });
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: {} }));
jest.mock("../../apps/admin-ui/src/app/shared/components/modals/EditProductModal", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/admin-ui/src/app/shared/components/modals/ViewProductModal", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/admin-ui/src/app/shared/components/modals/delete.confirmation.modal", () => ({ __esModule: true, default: () => null }));
const query = jest.fn();
jest.mock("@tanstack/react-query", () => ({
  useQuery: () => query(),
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

import ProductsPage from "../../apps/admin-ui/src/app/dashboard/products/page";

it.each([undefined, null, []])("renders a product with images=%s without losing the list", (images) => {
  const product = {
    id: "p1", title: "Product without a photo", slug: "no-photo", category: "Clothes",
    sale_price: 100, stock: 2, status: "Active", createdAt: "2026-12-01T12:00:00Z",
    ...(images === undefined ? {} : { images }),
  };
  query.mockReturnValue({ data: { data: [product], currentPage: 1, totalPages: 1 }, isLoading: false });
  const html = renderToStaticMarkup(<ProductsPage />);
  expect(html).toContain("Product without a photo");
  expect(html).toContain("Products Management");
});

it("keeps rendering the first image when one exists", () => {
  query.mockReturnValue({ data: { data: [{ id: "p1", title: "Photographed product", slug: "photo", category: "Clothes", images: [{ url: "https://example.com/product.png" }], sale_price: 100, stock: 2 }], currentPage: 1, totalPages: 1 }, isLoading: false });
  expect(renderToStaticMarkup(<ProductsPage />)).toContain('src="https://example.com/product.png"');
});
