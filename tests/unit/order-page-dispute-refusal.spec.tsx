/**
 * @jest-environment jsdom
 */
// The buyer's order page when reporting a problem (row 504, extended by row 831).
//
// The report entry point used to post the delivery stamp straight away and then
// leave the screen alone whatever came back, so a refusal looked like nothing
// had happened and invited another click. Row 831 folded the help request into
// the same entry point: the ask is written first, the stamp second, and the page
// has to stay honest about which of the two it knows landed.
import React from "react";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: "64b7f0f0f0f0f0f0f0f0f0f0" }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock("@packages/utils/currency", () => ({
  formatEgp: (value: number) => `${value} EGP`,
}));

const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: (...args: any[]) => postMock(...args) },
}));

import { toast } from "react-hot-toast";
import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

// Delivered, cash on delivery, no case open: the state that offers both buttons.
const deliveredCodOrder = () => ({
  id: ORDER_ID,
  status: "Pending",
  paymentMethod: "Cash on Delivery",
  deliveryStatus: "Delivered",
  total: 80,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
});

const REPORT_BUTTON = /problem/i;
const HELP_PATH = "/help-request/";
// The cash order page also reads its case row, which is not an order read: counting
// it as one made a refetch assertion pass before the refetch happened.
const CASE_PATH = "/cases/";

// The page reads the ask on mount as well as the order, so the mock answers by
// path: counting every get as a refetch would count that legitimate read.
const orderReads: any[] = [];
const queueOrderReads = (...orders: any[]) => {
  orderReads.length = 0;
  orderReads.push(...orders);
};
const orderReadCount = () =>
  getMock.mock.calls.filter(([url]) => !String(url).includes(HELP_PATH) && !String(url).includes(CASE_PATH)).length;

const openThePanel = async (type = "damaged") => {
  fireEvent.click(await screen.findByRole("button", { name: REPORT_BUTTON }));
  // No type is chosen for the buyer: the page already says whether the order
  // arrived, so the panel opens on a placeholder and submit stays disabled.
  const select = await screen.findByLabelText(/What went wrong\?/);
  fireEvent.change(select, { target: { value: type } });
  const box = await screen.findByLabelText(/What happened\?/);
  fireEvent.change(box, { target: { value: "The parcel arrived damaged." } });
  fireEvent.click(screen.getByRole("button", { name: /send to the seller/i }));
};

beforeEach(() => {
  jest.clearAllMocks();
  orderReads.length = 0;
  getMock.mockImplementation((url: string) => {
    if (String(url).includes(CASE_PATH)) return Promise.resolve({ data: { case: null } });
    if (String(url).includes(HELP_PATH)) {
      return Promise.resolve({
        data: { helpRequest: null, openCase: null, canOpenCase: false, reason: null, unlockAt: null },
      });
    }
    return Promise.resolve(orderReads.shift() ?? { data: { order: deliveredCodOrder() } });
  });
});

afterEach(cleanup);

it("refetches the order when the ask itself is refused, and shows the server's sentence", async () => {
  // The first read is the page as the buyer found it; the second is the order
  // after the refusal, which is what the server has known all along.
  queueOrderReads(
    { data: { order: deliveredCodOrder() } },
    { data: { order: deliveredCodOrder() } }
  );
  postMock.mockImplementation((url: string) => {
    if (String(url).includes("/help-request")) {
      return Promise.reject({
        response: { status: 409, data: { message: "This order already has a case open." } },
      });
    }
    return Promise.resolve({ data: { success: true } });
  });

  render(<OrderPage />);
  await openThePanel();

  await waitFor(() => expect(orderReadCount()).toBe(2));
  expect(toast.error).toHaveBeenCalledWith("This order already has a case open.");
  // Nothing was written, so nothing claims it was.
  expect(toast.success).not.toHaveBeenCalled();
});

it("keeps the ask when only the stamp is refused, and says nothing about the refusal", async () => {
  // The ask is the buyer's record of asking and it landed; the stamp is a second
  // write. Reporting the stamp's failure would read as "your message did not go".
  queueOrderReads(
    { data: { order: deliveredCodOrder() } },
    { data: { order: { ...deliveredCodOrder(), deliveryDisputedAt: new Date().toISOString() } } }
  );
  postMock.mockImplementation((url: string) => {
    if (String(url).includes("/help-request")) {
      return Promise.resolve({ data: { helpRequest: { id: "h1", createdAt: new Date().toISOString() } } });
    }
    return Promise.reject({
      response: { status: 400, data: { message: "A dispute is already open for this order." } },
    });
  });

  render(<OrderPage />);
  await openThePanel();

  await waitFor(() => expect(orderReadCount()).toBe(2));
  expect(toast.error).not.toHaveBeenCalled();
  // No auto-receive sentence: the stamp that causes it did not land.
  expect(toast.success).toHaveBeenCalledWith("Your problem is recorded.");
  await waitFor(() => expect(screen.getByText(/You reported a problem with this delivery/)).toBeTruthy());
});

it("does not refetch when both writes land, and shows the notice from the answer", async () => {
  queueOrderReads({ data: { order: deliveredCodOrder() } });
  postMock.mockImplementation((url: string) =>
    String(url).includes("/help-request")
      ? Promise.resolve({ data: { helpRequest: { id: "h1", createdAt: new Date().toISOString() } } })
      : Promise.resolve({ data: { success: true } })
  );

  render(<OrderPage />);
  await openThePanel();

  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith(
      "Your problem is recorded, and the order will not be marked as received automatically."
    )
  );
  await waitFor(() => expect(screen.getByText(/You reported a problem with this delivery/)).toBeTruthy());
  expect(orderReadCount()).toBe(1);
});

it("opens with no type chosen, and will not submit one the buyer did not pick", async () => {
  queueOrderReads({ data: { order: deliveredCodOrder() } });

  render(<OrderPage />);
  fireEvent.click(await screen.findByRole("button", { name: REPORT_BUTTON }));
  const select = (await screen.findByLabelText(/What went wrong\?/)) as HTMLSelectElement;

  expect(select.value).toBe("");
  const submit = screen.getByRole("button", { name: /send to the seller/i }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  expect(postMock).not.toHaveBeenCalled();
});

it("tells the buyer the seller was told, and when a case can open", async () => {
  getMock.mockImplementation((url: string) =>
    String(url).includes(HELP_PATH)
      ? Promise.resolve({
          data: {
            helpRequest: {
              id: "h1",
              createdAt: "2026-12-01T10:00:00Z",
              sellerNotifiedAt: "2026-12-01T10:00:05Z",
              caseUnlockedAt: "2026-12-20T10:00:00Z",
            },
            openCase: null,
            canOpenCase: false,
            reason: "locked",
            unlockAt: "2026-12-03T10:00:00Z",
            reasonSentence: null,
          },
        })
      : Promise.resolve({ data: { order: deliveredCodOrder() } })
  );

  render(<OrderPage />);

  await waitFor(() =>
    expect(screen.getByText(/The seller has been told\. A case can open on 20 Dec 2026\./)).toBeTruthy()
  );
});

it("does not promise an unlock date that has already passed", async () => {
  getMock.mockImplementation((url: string) =>
    String(url).includes(HELP_PATH)
      ? Promise.resolve({
          data: {
            helpRequest: {
              id: "h1",
              createdAt: "2026-12-01T10:00:00Z",
              sellerNotifiedAt: "2026-12-01T10:00:05Z",
              caseUnlockedAt: "2026-12-03T10:00:00Z",
            },
            openCase: null,
            canOpenCase: false,
            reason: "in_transit",
            unlockAt: null,
            reasonSentence: "The carrier still has this parcel, so a case cannot open yet.",
          },
        })
      : Promise.resolve({ data: { order: deliveredCodOrder() } })
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/The seller has been told\./)).toBeTruthy());
  expect(screen.queryByText(/A case can open on/)).toBeNull();
});
