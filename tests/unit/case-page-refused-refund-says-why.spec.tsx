/**
 * @jest-environment jsdom
 */
// The buyer's case page, on the one row where a refund was attempted and refused - mounted on the
// payload the endpoint actually sends.
//
// The row. The refusal is written as `refundStatus: "manual"` plus `refundProviderRefusedAt`, and
// `refundStatusOf` is the one reader that pairs them into `manual_refused`. The order page and the
// copy module were given that state; nothing mounted the case page, so a page that stopped asking
// would have kept every suite green.
//
// The first version of this case passed and proved nothing. It stubbed the order with the stamp
// written by hand, and the endpoint never sent that field to a buyer: the select read it to choose
// `refundFailed` and the response withheld it, so on a real payload `providerRefusedRefund` was
// false, `refundStatusOf` answered `manual`, and the page printed the ordinary hand sentence. The
// case was green over a row that cannot occur.
//
// So the fixture is not written here. It is built through `orderDetailLineView("buyer")`, the
// projection the detail response is picked from, and `pickFields` over a raw row. Two mutations
// red it, and they are the two that matter:
//   - the page stops reading `refundStatusOf` for the money line: the refusal sentence is not
//     found;
//   - the response stops sending the stamp: the fixture loses it with the view, the reader
//     answers `manual`, and the case reds. A hand-written fixture would have stayed green.
//
// The second case is the control the state needs: an ordinary `manual` row - a cash dispute, a row
// the sweep cannot watch - keeps the hand sentence and is told nothing was refused, because
// nothing refused it.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {};
  return { __esModule: true, default: prisma, prisma, PrismaClient: class {} };
});
// The controller's module graph builds a Stripe client at import time, so the key has to exist
// before the require below; an import statement would be hoisted above it.
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_placeholder";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://u:p@localhost:5432/db";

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

const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: (...args: any[]) => postMock(...args) },
}));

import { render, screen, cleanup, waitFor } from "@testing-library/react";

// jsdom has no fetch, and the controller's module graph builds a Stripe client at import time
// which insists on one. Nothing here calls the network; the stub exists so the require below can
// run in this environment.
(globalThis as any).fetch = (globalThis as any).fetch ?? (() => Promise.resolve({ ok: true, json: async () => ({}) }));

const {
  orderDetailLineView,
  pickFields,
}: typeof import("../../apps/order-service/src/controllers/order/orders") = require("../../apps/order-service/src/controllers/order/orders");
import CasePage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/case/page";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const ASK = {
  helpRequest: { id: "h1", createdAt: "2026-12-01T10:00:00Z", type: "damaged" },
  openCase: { id: "c1", status: "decided" },
  canOpenCase: false,
  reason: "case_already_open",
  unlockAt: null,
  reasonSentence: null,
};

// `decisionOutcome` is what makes the page print the money line at all, so the case row carries
// one in both tests: the difference between them is the order's stamp and nothing else, which is
// what makes the pair a control rather than two fixtures.
const decidedCase = {
  id: "c1",
  status: "decided",
  decisionOutcome: "full_refund",
  decidedAt: "2026-12-09T10:00:00Z",
  openedAt: "2026-12-03T10:00:00Z",
};

// The row as the database holds it, and the payload as the detail response builds it. Everything
// the page reads comes through the projection; nothing is added by hand.
const buyerPayload = (row: Record<string, unknown>) => pickFields(row, orderDetailLineView("buyer"));

const refusedRow = {
  id: ORDER_ID,
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 200,
  refundStatus: "manual",
  refundProviderRefusedAt: "2026-12-10T10:00:00Z",
};

const handOwedRow = {
  id: ORDER_ID,
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 200,
  refundStatus: "manual",
};

const serve = (payload: any, orderCase: any, orderPayload: any) => {
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/get-order-details/")) return Promise.resolve({ data: { order: orderPayload } });
    if (String(url).includes("/help-request/")) return Promise.resolve({ data: payload });
    if (String(url).includes("/cases/")) return Promise.resolve({ data: { case: orderCase } });
    return Promise.reject(new Error(`unexpected read ${url}`));
  });
};

beforeEach(() => jest.clearAllMocks());
afterEach(cleanup);

it("tells the buyer the provider refused, and claims neither a send nor that the money is owed", async () => {
  // The stamp is on the payload only because the buyer's projection carries it: this is the
  // assertion that a response which withholds it again takes this case down with it.
  expect(buyerPayload(refusedRow)).toHaveProperty("refundProviderRefusedAt", "2026-12-10T10:00:00Z");

  serve(ASK, decidedCase, buyerPayload(refusedRow));

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText(/nothing will be paid until a person has checked/)).toBeTruthy()
  );
  // The sentence this case used to assert is gone with the reading that produced it: on a stamp
  // that may mean a check rather than a send, "tried to send your refund back ... and it was
  // refused" claims an attempt nobody can point at. The case holds the replacement's shape rather
  // than its words - the disclaimer is present, the send claim is not - so a copy edit that keeps
  // both true passes and one that puts the claim back reds.
  expect(screen.queryByText(/tried to send your refund back to your payment provider and it was refused/)).toBeNull();
  // The ordinary hand sentence would say the team pays these back "rather than through your
  // payment method", which reads as a choice; on this row it would be a second, wrong story.
  expect(screen.queryByText(/rather than through your payment method/)).toBeNull();
});

it("keeps the ordinary hand-refund sentence on a manual row nothing refused", async () => {
  // `pickFields` carries every key of the view, so an unstamped row has the key with no value.
  expect(buyerPayload(handOwedRow).refundProviderRefusedAt).toBeUndefined();

  serve(ASK, decidedCase, buyerPayload(handOwedRow));

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText(/The money is still owed to you\. Our team pays these back by hand/)).toBeTruthy()
  );
  expect(screen.queryByText(/refused/)).toBeNull();
});
