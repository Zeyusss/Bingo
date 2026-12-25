/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";
import ViewProductModal from "../../apps/admin-ui/src/app/shared/components/modals/ViewProductModal";

it("opens the storefront product by slug rather than by the database id", () => {
  const base = "https://store.example.test";
  const before = process.env.NEXT_PUBLIC_USER_UI_LINK;
  process.env.NEXT_PUBLIC_USER_UI_LINK = base;
  const open = jest.spyOn(window, "open").mockImplementation(() => null);
  try {
    render(
      <ViewProductModal
        product={{ id: "product-123", slug: "brass-reading-lamp", title: "Lamp", sale_price: 100, stock: 2 }}
        isOpen
        onClose={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Go to Product Page" }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(`${base}/product/brass-reading-lamp`, "_blank");
  } finally {
    open.mockRestore();
    if (before === undefined) delete process.env.NEXT_PUBLIC_USER_UI_LINK;
    else process.env.NEXT_PUBLIC_USER_UI_LINK = before;
  }
});
