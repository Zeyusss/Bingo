/**
 * @jest-environment jsdom
 */
// Row 484, the surfaces the seller's answer touches: the screen they answer from,
// and the line it leaves in both inboxes.
import fs from "fs";
import path from "path";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";

const push = jest.fn();
jest.mock("next/navigation", () => ({
  __esModule: true,
  useRouter: () => ({ push, replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
}));

jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import toast from "react-hot-toast";
import http from "apps/seller-ui/src/utils/axiosInstance";
import HelpRequestsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/help-requests/page";

const api = http as any;

const request = {
  id: "req-1",
  orderId: "65f1a2b3c4d5e6f7a8b9c0d1",
  orderRef: "#B9C0D1",
  orderStatus: "Paid",
  type: "damaged",
  message: "The screen is cracked.",
  createdAt: "2026-12-06T10:00:00.000Z",
  caseUnlockedAt: "2026-12-08T10:00:00.000Z",
};

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => cleanup());

it("shows the buyer's words, the order and both answers", async () => {
  api.get.mockResolvedValue({ data: { requests: [request] } });

  render(<HelpRequestsPage />);

  const row = await screen.findByTestId("help-request-row");
  expect(row.textContent).toContain("It arrived damaged");
  expect(row.textContent).toContain("The screen is cracked.");
  expect(row.textContent).toContain("#B9C0D1");
  // Declining is a button, not an absence of one: silence and refusal must not
  // look the same to the buyer.
  expect(screen.getByText("I will help")).toBeTruthy();
  expect(screen.getByText("Cannot help")).toBeTruthy();
});

it("sends the answer and opens the chat the line was written in", async () => {
  api.get.mockResolvedValue({ data: { requests: [request] } });
  api.post.mockResolvedValue({ data: { answered: "accept", conversationId: "conv-1" } });

  render(<HelpRequestsPage />);
  fireEvent.click(await screen.findByText("I will help"));

  await waitFor(() =>
    expect(api.post).toHaveBeenCalledWith("/order/api/seller/help-requests/req-1/answer", {
      answer: "accept",
    })
  );
  await waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard/inbox?conversationId=conv-1"));
  await waitFor(() => expect(screen.queryByTestId("help-request-row")).toBeNull());
});

it("says the list could not be read instead of showing it as empty", async () => {
  api.get.mockRejectedValue({
    response: { data: { message: MONEY_REFUSALS.noShopOnRead } },
  });

  render(<HelpRequestsPage />);

  const error = await screen.findByTestId("help-requests-error");
  // The screen prints the server's sentence, and the sentence is the module's now: a shop-less
  // account is told how to fix it rather than that a shop was not found.
  expect(error.textContent).toContain(MONEY_REFUSALS.noShopOnRead);
  expect(screen.queryByTestId("help-requests-empty")).toBeNull();
});

it("says no requests are waiting only when the read worked", async () => {
  api.get.mockResolvedValue({ data: { requests: [] } });

  render(<HelpRequestsPage />);

  expect(await screen.findByTestId("help-requests-empty")).toBeTruthy();
  expect(screen.queryByTestId("help-requests-error")).toBeNull();
});

// The line itself, in both inboxes. A render test of the whole chat pulls in the
// socket, the pagers and the attachment uploader; what matters here is that the
// system branch exists before the bubble branch and that it is not a bubble.
describe("the system line in both inboxes", () => {
  const root = path.resolve(__dirname, "../..");
  const sources = {
    "user-ui": fs.readFileSync(
      path.join(root, "apps/user-ui/src/app/(routes)/inbox/page.tsx"),
      "utf8"
    ),
    "seller-ui": fs.readFileSync(
      path.join(root, "apps/seller-ui/src/app/(routes)/dashboard/inbox/page.tsx"),
      "utf8"
    ),
  };

  it.each(Object.entries(sources))("%s draws it as a centred line, not a bubble", (_name, source) => {
    expect(source).toContain('msg.kind === "system" || msg.senderType === "system"');
    expect(source).toContain('data-message-kind="system"');
    // The branch has to come before the own-message branch, or a system line is
    // drawn as the other person's bubble again.
    expect(source.indexOf('msg.kind === "system"')).toBeLessThan(
      source.indexOf('msg.senderType === "user"') === -1
        ? source.indexOf('msg.senderType === "seller"')
        : source.indexOf('msg.senderType === "user"')
    );
  });
});

// The queue's own count, and the pager's disabled state (row 494 follow-up).
//
// Two things a rendered page showed that a passing spec had not: the count lived
// only at the bottom, so on a long queue nothing at the top said there was more,
// and a dead button looked like a live one that happened to be faint. jsdom does
// not compute styles, so the styling half is asserted as the classes that make the
// difference - the render is what proves it looks like a dead button.
const many = Array.from({ length: 50 }, (_, index) => ({
  ...request,
  id: `req-${index + 1}`,
  orderRef: `#B9C0${String(index + 1).padStart(2, "0")}`,
}));

it("says how many requests there are beside the title, and gives a dead button a flat shape", async () => {
  api.get.mockResolvedValue({
    data: { requests: many, page: 1, limit: 50, total: 51, totalPages: 2 },
  });

  render(<HelpRequestsPage />);
  await screen.findAllByTestId("help-request-row");

  // Beside the title, in the same words the pager uses.
  const count = screen.getByTestId("help-requests-count");
  expect(count.textContent).toBe("51 open requests, newest first");
  // The pager still says the same sentence at the bottom, and stays where it was.
  const pager = screen.getByTestId("help-requests-pager");
  expect(pager.textContent).toContain("51 open requests");
  expect(pager.textContent).toContain("Page 1 of 2");

  const previous = screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement;
  const next = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;

  expect(previous.disabled).toBe(true);
  expect(next.disabled).toBe(false);
  // The dead one is a different shape, not the live pill at half opacity: no fill,
  // a hairline border and a lighter label.
  expect(String(previous.className).split(/\s+/)).toContain("disabled:bg-transparent");
  expect(String(previous.className).split(/\s+/)).toContain("disabled:border-gray-200");
  expect(String(previous.className).split(/\s+/)).toContain("disabled:text-gray-400");
  expect(previous.className).not.toContain("disabled:opacity-50");
  // The live one keeps the pill it had.
  expect(String(next.className).split(/\s+/)).toContain("bg-gray-100");
});

it("counts one request in the singular and says nothing at all when the queue is empty", async () => {
  api.get.mockResolvedValue({ data: { requests: [request], page: 1, total: 1, totalPages: 1 } });

  const first = render(<HelpRequestsPage />);
  await screen.findByTestId("help-request-row");
  expect(screen.getByTestId("help-requests-count").textContent).toBe(
    "1 open request, newest first"
  );
  first.unmount();

  // Zero is the empty card's sentence, not a count above it.
  api.get.mockResolvedValue({ data: { requests: [], page: 1, total: 0, totalPages: 1 } });
  render(<HelpRequestsPage />);
  await screen.findByTestId("help-requests-empty");
  expect(screen.queryByTestId("help-requests-count")).toBeNull();
});

// The edge the render caught (row 494, follow-up): the pager renders with the rows,
// so answering the only card on a page above the first took Previous and Next off
// the screen with it. The count kept printing the queue while the card said nothing
// was waiting, and a reload was the only way back to the other pages.
const pageOfFifty = Array.from({ length: 50 }, (_, index) => ({
  ...request,
  id: `req-${index + 1}`,
  orderRef: `#B9C0${String(index + 1).padStart(2, "0")}`,
}));

it("steps back a page when an answer empties it, instead of taking the pager with the last card", async () => {
  const lastRow = { ...request, id: "req-51", orderRef: "#B9C051" };
  api.get.mockImplementation(async (url: string) => {
    if (String(url).includes("page=2")) {
      return { data: { requests: [lastRow], page: 2, limit: 50, total: 51, totalPages: 2 } };
    }
    // After the answer the open queue holds fifty, which is one page.
    const total = api.post.mock.calls.length > 0 ? 50 : 51;
    return {
      data: { requests: pageOfFifty, page: 1, limit: 50, total, totalPages: Math.ceil(total / 50) },
    };
  });
  api.post.mockResolvedValue({ data: {} });

  render(<HelpRequestsPage />);
  await screen.findAllByTestId("help-request-row");

  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  await waitFor(() => expect(screen.getAllByTestId("help-request-row")).toHaveLength(1));

  fireEvent.click(screen.getByText("I will help"));

  // Back on page one with its rows, not on an empty page with no pager.
  await waitFor(() => expect(screen.getAllByTestId("help-request-row")).toHaveLength(50));
  expect(api.get).toHaveBeenLastCalledWith("/order/api/seller/help-requests?page=1");
  expect(screen.getByTestId("help-requests-count").textContent).toBe(
    "50 open requests, newest first"
  );
  // The empty card is the thing that must not appear: it says nothing is waiting
  // while fifty requests still are. The pager itself is gone here only because the
  // queue now fits one page, which is the honest reason for it to be gone.
  expect(screen.queryByTestId("help-requests-empty")).toBeNull();
  expect(screen.queryByTestId("help-requests-pager")).toBeNull();
});

it("shows the empty state when the last row of the queue goes, not a page that claims rows it does not have", async () => {
  api.get.mockResolvedValue({ data: { requests: [request], page: 1, total: 1, totalPages: 1 } });
  api.post.mockResolvedValue({ data: {} });

  render(<HelpRequestsPage />);
  await screen.findByTestId("help-request-row");
  fireEvent.click(screen.getByText("I will help"));

  await screen.findByTestId("help-requests-empty");
  // Nothing left to page through, and nothing left to count.
  expect(screen.queryByTestId("help-requests-pager")).toBeNull();
  expect(screen.queryByTestId("help-requests-count")).toBeNull();
  // It did not go looking for a page that does not exist.
  expect(api.get).toHaveBeenCalledTimes(1);
});

it("steps back when the service answers an empty page above the first, because rows were answered elsewhere", async () => {
  // The same trap from the other direction: another tab answers the rows, so page
  // two comes back empty while the queue still holds some.
  api.get.mockImplementation(async (url: string) => {
    if (String(url).includes("page=2")) {
      return { data: { requests: [], page: 2, limit: 50, total: 51, totalPages: 2 } };
    }
    return {
      data: { requests: pageOfFifty, page: 1, limit: 50, total: 51, totalPages: 2 },
    };
  });

  render(<HelpRequestsPage />);
  await screen.findAllByTestId("help-request-row");
  fireEvent.click(screen.getByRole("button", { name: "Next" }));

  await waitFor(() => expect(screen.getAllByTestId("help-request-row")).toHaveLength(50));
  expect(api.get).toHaveBeenLastCalledWith("/order/api/seller/help-requests?page=1");
  expect(screen.queryByTestId("help-requests-empty")).toBeNull();
});

it("says where the answer is, not that the buyer has been told", async () => {
  // Row 1891. The route writes the answer into the conversation and sends the notice best effort,
  // so "The buyer has been told you will help" claimed a delivery the code had not established.
  // Both answers now name where the answer actually is.
  api.get.mockResolvedValue({ data: { requests: [request] } });
  api.post.mockResolvedValue({ data: { answered: "accept", conversationId: "conv-1" } });

  render(<HelpRequestsPage />);
  fireEvent.click(await screen.findByText("I will help"));

  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith(
      "Your answer is in your chat with the buyer, where they can reply."
    )
  );
  expect(toast.success).not.toHaveBeenCalledWith(expect.stringMatching(/has been told/));
});

it("says the same thing for a refusal, and claims no delivery either", async () => {
  api.get.mockResolvedValue({ data: { requests: [request] } });
  api.post.mockResolvedValue({ data: { answered: "refuse", conversationId: "conv-2" } });

  render(<HelpRequestsPage />);
  fireEvent.click(await screen.findByText("Cannot help"));

  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith("Your answer is in your chat with the buyer.")
  );
  expect(toast.success).not.toHaveBeenCalledWith(expect.stringMatching(/has been told/));
});
