/**
 * @jest-environment jsdom
 */
// The order page's delivery-step control has to raise the code dialog when the server refuses.
//
// The provider is mounted once, and where it is mounted is the whole question: a page that calls
// withStepUp(stepUp.ensure, ...) with no provider above it gets the context default, which answers
// "do not retry" (utils/adminStepUp.tsx), so the operator is refused with no field to enter a code.
// The order page is a sibling of /dashboard, so a provider mounted in the dashboard layout never
// reached it.
//
// Two cases, because the app's root layout is not renderable in this harness: its `global.css`
// import breaks the transform outright, and with that mocked the app's own `Providers` throws
// `window.matchMedia is not a function`. So the mount is pinned by reading the layout, and the
// behaviour by rendering the exported providers around the page, exactly as the layout mounts them.
import { readFileSync } from "fs";
import { join } from "path";
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";

// jsdom has no matchMedia; the toast provider the app mounts asks it for the viewport.
if (!window.matchMedia) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

// The layout imports the app's global stylesheet, which jest cannot parse.
jest.mock("../../apps/admin-ui/src/app/global.css", () => ({}), { virtual: true });
jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);

const getMock = jest.fn();
const putMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    put: (...args: any[]) => putMock(...args),
    post: (...args: any[]) => postMock(...args),
  },
  setToastFunction: jest.fn(),
}));

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "64b7f0f0f0f0f0f0f0f0f0f0" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => "/order/64b7f0f0f0f0f0f0f0f0f0f0",
  useSearchParams: () => new URLSearchParams(),
}));

import { AdminProviders } from "../../apps/admin-ui/src/app/layout";
import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  putMock.mockReset();
  postMock.mockReset();
});

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const orderRow = {
  id: ORDER_ID,
  orderNumber: "ORD-000001",
  status: "Paid",
  deliveryStatus: "Ordered",
  total: 500,
  paymentMethod: "Cash on Delivery",
  refundStatus: null,
  refundedMinor: 0,
  refundSettledMinor: 0,
  user: { name: "Buyer", email: "buyer@example.com" },
  shop: { name: "Shop" },
  items: [],
};

const stepUpRefusal = {
  response: {
    status: 403,
    data: { code: "REAUTH_REQUIRED", message: "Enter a code from your authenticator to continue." },
  },
};

const layoutSource = (path: string) => readFileSync(join(__dirname, "../..", path), "utf8");

describe("the code dialog on the order route", () => {
  it("mounts the dialog where every route is under it, and only once", () => {
    // The root layout renders its children through the exported providers, which is what the case
    // below renders - so the mount and the behaviour cannot drift apart.
    const root = layoutSource("apps/admin-ui/src/app/layout.tsx");
    expect(root).toMatch(/<AdminProviders>\{children\}<\/AdminProviders>/);
    expect(root).toMatch(/<AdminStepUpProvider>\{children\}<\/AdminStepUpProvider>/);

    // Exactly one mount: the dashboard layout carries none, which is what left the order page
    // outside the dialog. Two would work and would put a second dialog in the dashboard.
    const dashboard = layoutSource("apps/admin-ui/src/app/dashboard/layout.tsx");
    expect(dashboard).not.toContain("AdminStepUpProvider");
  });

  it("raises the dialog when the server refuses the delivery step, and retries the write", async () => {
    getMock.mockResolvedValue({ data: { order: orderRow } });
    putMock.mockRejectedValueOnce(stepUpRefusal);

    // The page under the app's own providers, exactly as the root layout mounts them.
    render(
      <AdminProviders>
        <OrderPage />
      </AdminProviders>
    );

    const select = await screen.findByRole("combobox");
    fireEvent.change(select, { target: { value: "Shipped" } });

    // The select no longer writes: it records the step and asks. The confirm control is what sends
    // the PUT, so the refusal this case is about can only come back after it is pressed. Without
    // this the change produces no request, no refusal and no dialog - the assertion below was
    // reading the old flow, not a broken one.
    fireEvent.click(screen.getByTestId("status-confirm-yes"));

    // The dialog, not a toast: this is the only thing that tells "wired" from "wired to a provider
    // that is not mounted", because the refusal path is identical and only the provider differs.
    await waitFor(() => expect(screen.getByText("Confirm with your authenticator")).toBeTruthy());
    expect(putMock).toHaveBeenCalledTimes(1);
    expect(putMock.mock.calls[0][0]).toBe(`/order/api/admin-update-status/${ORDER_ID}`);

    // Answering it retries the same write once the code is accepted.
    postMock.mockResolvedValue({ data: { ok: true } });
    putMock.mockResolvedValueOnce({ data: { ok: true } });
    fireEvent.change(screen.getByPlaceholderText("123456"), { target: { value: "123456" } });
    fireEvent.click(screen.getByText("Confirm"));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/admin-mfa/step-up", { code: "123456" }));
    await waitFor(() => expect(putMock).toHaveBeenCalledTimes(2));
    expect(putMock.mock.calls[1][0]).toBe(`/order/api/admin-update-status/${ORDER_ID}`);
  });
});
