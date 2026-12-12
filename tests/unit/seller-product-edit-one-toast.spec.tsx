/**
 * @jest-environment jsdom
 */
// A failed product edit said two things at once: the interceptor's sentence ("The server had
// a problem with that request...") and the page's own "Could not update the product", stacked
// under it. On a phone the second one sat behind the bottom edge of the screen, so the sentence
// that explains the failure was the one a seller could not read.
//
// One answer gets one toast. The interceptor marks the answers it toasted (utils/error-toast),
// and the page asks that same reader before adding its own, which is what the withdrawals page
// already does. These cases pin the page's half: nothing of its own on an answer already
// toasted, and its own fallback only when the interceptor said nothing.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/all-products",
}));
jest.mock("react-hot-toast", () => ({ __esModule: true, default: { error: jest.fn(), success: jest.fn() } }));
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import toast from "react-hot-toast";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { markToastShown } from "apps/seller-ui/src/utils/error-toast";
import AllProductsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/all-products/page";

// The dialog loads its category list with the platform fetch; these cases are about the save.
(global as any).fetch = jest.fn(async () => ({ ok: true, json: async () => ({ categories: ["general"] }) }));

const http = axiosInstance as any;
const toastError = (toast as any).error as jest.Mock;

const PRODUCT = {
  id: "p1",
  title: "Fix Product",
  slug: "fix-product",
  regular_price: 80,
  sale_price: null,
  stock: 50,
  category: "general",
  tags: "fixture",
  images: [],
  status: "active",
  isDeleted: false,
};

const answer = (status: number, message: string) => {
  const error: any = new Error(message);
  error.response = { status, data: { message }, headers: {} };
  return error;
};

const openEditorAndSave = async () => {
  await waitFor(() => expect(screen.getAllByText(/edit/i).length).toBeGreaterThan(0));
  fireEvent.click(screen.getAllByText(/edit/i)[0]);
  // The dialog only enables Save once the form differs from what it opened with.
  const title = await screen.findByDisplayValue("Fix Product");
  fireEvent.change(title, { target: { value: "Fix Product renamed" } });
  fireEvent.click(screen.getByText("Save Changes"));
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AllProductsPage />
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  http.get.mockResolvedValue({
    data: {
      products: [PRODUCT],
      pagination: { total: 1, page: 1, limit: 10, totalPages: 1, hasNext: false, hasPrev: false },
      summary: { totalProducts: 1, inStockCount: 1, outOfStockCount: 0 },
    },
  });
});

afterEach(cleanup);

describe("a failed product edit", () => {
  it("adds no toast of its own when the interceptor already said the sentence", async () => {
    // The interceptor toasted this answer and marked it; the page must stay quiet.
    const error = answer(500, "Internal Server Error");
    markToastShown(error);
    http.put.mockRejectedValue(error);

    renderPage();
    await openEditorAndSave();

    await waitFor(() => expect(http.put).toHaveBeenCalled());
    // Give the rejection a turn to settle before asserting the absence of a second toast.
    await waitFor(() => expect(toastError).not.toHaveBeenCalled());
    // What the seller is told instead, in the dialog they are still looking at.
    expect(await screen.findByText("Your changes may not have been saved.")).toBeTruthy();
  });

  it("says the route's sentence itself when the interceptor stayed quiet", async () => {
    // A 4xx is not toasted by the interceptor, so the page is the only owner of the message.
    http.put.mockRejectedValue(answer(400, "The title is required."));

    renderPage();
    await openEditorAndSave();

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("The title is required."));
    expect(toastError).toHaveBeenCalledTimes(1);
  });

  it("says nothing about a lost edit when the save landed", async () => {
    // The line is about a refused save. A dialog that always carried it would tell a seller
    // their edit was lost on the way out of a save that worked.
    http.put.mockResolvedValue({ data: { success: true } });

    renderPage();
    await openEditorAndSave();

    await waitFor(() => expect(http.put).toHaveBeenCalled());
    expect(screen.queryByText("Your changes may not have been saved.")).toBeNull();
  });

  it("falls back to its own line when the answer carries no sentence", async () => {
    http.put.mockRejectedValue(answer(400, ""));

    renderPage();
    await openEditorAndSave();

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Could not update the product"));
    expect(toastError).toHaveBeenCalledTimes(1);
  });
});
