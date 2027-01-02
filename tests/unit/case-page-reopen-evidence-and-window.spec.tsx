/**
 * @jest-environment jsdom
 */
// The buyer's one ask for another look, on the case page.
//
// The screen told the buyer they could ask once, in the same paragraph that gave them a note box,
// and then posted only the note. The route has taken up to six photos since the ask was built
// (`cases.ts:2321`), so a buyer holding a photo of what changed had no way to attach it and the
// admin decided on a description. The window was the other half of the same paragraph: it said
// "within seven days of the decision" and never named the day, so the one date that ends the ask
// was the one date the screen left the buyer to work out.
//
// These cases assert the screen, not the sentence: a file input is on it, a chosen photo reaches
// the ask's body, the day the window closes is printed, and a refused request tells the buyer the
// ask is spent.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { toast } from "react-hot-toast";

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

import CasePage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/case/page";
import { reopenRequestView } from "@packages/utils/case-reopen-request";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
const DECIDED_AT = "2026-12-20T10:00:00.000Z";

const decidedCase = {
  id: "case-1",
  status: "decided",
  type: "not_received",
  openedAt: "2026-12-10T10:00:00.000Z",
  decidedAt: DECIDED_AT,
  decisionOutcome: "no_refund",
  reasonCode: "not_enough_evidence",
  decisionAmountMinor: null,
  sellerMessagedAt: null,
  closeReason: null,
};

/** The decided case, with the reopen answer the case read carries beside it. */
const serve = (reopenRequest: any) => {
  getMock.mockImplementation((url: string) => {
    const path = String(url);
    if (path.includes("/get-order-details/")) return Promise.resolve({ data: { order: { orderSupport: { action: "view_case" } } } });
    if (path.includes("/help-request/"))
      return Promise.resolve({
        data: { helpRequest: null, openCase: null, canOpenCase: false, reason: null, unlockAt: null, reasonSentence: null },
      });
    if (path.includes(`/cases/${ORDER_ID}`)) return Promise.resolve({ data: { case: decidedCase, events: [], reopenRequest } });
    if (path.includes("/cases/photos"))
      return Promise.resolve({ data: { photos: [{ fileId: "f1", path: "cases/one.jpg" }] } });
    return Promise.reject(new Error(`unexpected read ${path}`));
  });
};

beforeEach(() => jest.clearAllMocks());
afterEach(cleanup);

describe("the buyer's one ask, on the case page", () => {
  it("offers the photo picker the route already takes, and names the day the ask closes", async () => {
    const view = reopenRequestView({ request: null, decidedAt: DECIDED_AT, now: new Date("2026-12-22T10:00:00.000Z") });
    expect(view.canRequest).toBe(true);
    serve(view);

    const { container } = render(<CasePage />);

    await waitFor(() => expect(screen.getByText(/You can ask for the case to be looked at again/)).toBeTruthy());

    // The evidence field: a file input, more than one file, enabled, and nothing about it required.
    const picker = container.querySelector("#reopen-photo") as HTMLInputElement | null;
    expect(picker).not.toBeNull();
    expect(picker!.getAttribute("type")).toBe("file");
    expect(picker!.hasAttribute("multiple")).toBe(true);
    expect(picker!.disabled).toBe(false);
    expect(screen.getByText(/a note alone is allowed/i)).toBeTruthy();

    // The window's last day, in words: the paragraph says seven days, and this line says which day
    // that is. It is the window's end and not the decision's date, so both are checked.
    const endsAt = String(view.window?.endsAt);
    const endsWords = new Date(endsAt).toLocaleDateString("en-GB", {
      timeZone: process.env.MARKETPLACE_TIME_ZONE || "Africa/Cairo",
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    const line = screen.getByText(/You can ask until/);
    expect(line.textContent).toContain(endsWords);
  });

  it("sends the photo with the ask, so the admin decides on evidence and not on a description", async () => {
    serve(reopenRequestView({ request: null, decidedAt: DECIDED_AT, now: new Date("2026-12-22T10:00:00.000Z") }));

    // The upload route answers with what it stored, and the ask with nothing the screen reads.
    postMock.mockImplementation((url: string) =>
      String(url).includes("/cases/photos")
        ? Promise.resolve({ data: { photos: [{ fileId: "f1", path: "cases/one.jpg" }] } })
        : Promise.resolve({ data: {} }),
    );

    const { container } = render(<CasePage />);
    await waitFor(() => expect(screen.getByText(/You can ask for the case to be looked at again/)).toBeTruthy());

    const picker = container.querySelector("#reopen-photo") as HTMLInputElement;
    const photo = new File(["bytes"], "damage.jpg", { type: "image/jpeg" });
    fireEvent.change(picker, { target: { files: [photo] } });

    // The upload lands first, and the preview is what says it did.
    await waitFor(() => expect(screen.getByTestId("reopen-photos")).toBeTruthy());
    expect(postMock).toHaveBeenCalledWith("/order/api/cases/photos", expect.anything());

    fireEvent.change(screen.getByLabelText(/What is new\?/), { target: { value: "The crack got worse." } });
    fireEvent.click(screen.getByRole("button", { name: /Ask for another look/i }));

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(`/order/api/cases/${ORDER_ID}/reopen-request`, {
        note: "The crack got worse.",
        photos: [{ fileId: "f1", path: "cases/one.jpg" }],
      }),
    );
    expect(toast.success).toHaveBeenCalled();
  });

  it("tells the buyer the ask is spent once the admin has refused it", async () => {
    const view = reopenRequestView({
      // Two photos on the ask: the view counts them itself, so the fixture gives it the rows it counts.
      request: {
        status: "refused",
        requestedAt: "2026-12-21T10:00:00.000Z",
        refusalReason: "The photos do not show damage.",
        photos: [{ fileId: "f1" }, { fileId: "f2" }],
      },
      decidedAt: DECIDED_AT,
      now: new Date("2026-12-22T10:00:00.000Z"),
    });
    serve(view);

    const { container } = render(<CasePage />);

    // The answer is the view's own sentence, and it says both what the admin decided and that the
    // one ask this case allows has been used.
    const answer = await screen.findByText(new RegExp(String(view.request?.answer).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    expect(answer.textContent).toContain("The photos do not show damage.");
    expect(String(view.request?.answer)).toMatch(/one request this case allows/i);

    // And nothing offers a second ask.
    expect(container.querySelector("#reopen-photo")).toBeNull();
    expect(screen.queryByRole("button", { name: /Ask for another look/i })).toBeNull();
  });
});
