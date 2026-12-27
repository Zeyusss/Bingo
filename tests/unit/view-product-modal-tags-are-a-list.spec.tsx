/** @jest-environment jsdom */
// The admin products list crashed on View, and nothing in the suite could see it.
//
// `ViewProductModal` called `product.tags.split(',')` on the raw column. The column is `String[]`
// in the schema and every writer normalises to an array before storing, so the call threw
// `split is not a function` on mount. React aborted the render, the modal never appeared, and the
// page went to "Something went wrong" - a frame after the click looked exactly like a frame
// before it, which is why it read as an unwired button until someone drove the real stack.
//
// No case covered it because the component had only a storefront-link case, built from a product
// with no tags at all: the `product.tags &&` guard was false, the throwing line never ran, and the
// case passed for the reason the defect existed.
import { render, screen } from "@testing-library/react";
import ViewProductModal from "../../apps/admin-ui/src/app/shared/components/modals/ViewProductModal";

const product = (tags: unknown) => ({
  id: "product-123",
  slug: "brass-reading-lamp",
  title: "Brass reading lamp",
  sale_price: 100,
  stock: 2,
  tags,
});

describe("the admin view-product modal", () => {
  it("mounts with the tags the column actually stores, an array", () => {
    render(<ViewProductModal product={product(["Electronics", "Audio"])} isOpen onClose={jest.fn()} />);

    // The modal is on screen at all - the assertion the crash removed the possibility of.
    expect(screen.getByText("Brass reading lamp")).toBeTruthy();
    // And each tag is drawn as its own chip, trimmed, with no comma left in it: the old call split
    // the value, so an array printed nothing and a string printed one chip per comma.
    expect(screen.getByText("Electronics")).toBeTruthy();
    expect(screen.getByText("Audio")).toBeTruthy();
    expect(screen.queryByText("Electronics, Audio")).toBeNull();
  });

  it("draws nothing rather than throwing when the value is not a list", () => {
    // Not a shape this column is expected to hold - the schema stores `String[]` and the one call
    // site passes the raw row. It is the branch that makes the crash impossible, and it is
    // reachable: the prop is typed `any`, which is how a stored array met a `.split` here before.
    render(<ViewProductModal product={product(42)} isOpen onClose={jest.fn()} />);
    expect(screen.getByText("Brass reading lamp")).toBeTruthy();
    expect(screen.queryByText("Tags")).toBeNull();
  });

  it("draws no tags section for a row with none, rather than an empty one", () => {
    render(<ViewProductModal product={product([])} isOpen onClose={jest.fn()} />);
    expect(screen.queryByText("Tags")).toBeNull();
  });
});
