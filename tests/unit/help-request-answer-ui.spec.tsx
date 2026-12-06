/**
 * @jest-environment jsdom
 */
// Row 484, the surfaces the seller's answer touches: the screen they answer from,
// and the line it leaves in both inboxes.
import React from "react";
import fs from "fs";
import path from "path";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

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
  api.get.mockRejectedValue({ response: { data: { message: "Shop not found." } } });

  render(<HelpRequestsPage />);

  const error = await screen.findByTestId("help-requests-error");
  expect(error.textContent).toContain("Shop not found.");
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
