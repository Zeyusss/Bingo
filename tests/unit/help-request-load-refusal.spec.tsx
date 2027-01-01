/**
 * @jest-environment jsdom
 */
// Row 4396: the seller's help-requests screen reported a server refusal as a generic load failure.
//
// `RECORD_UNREADABLE` is the middleware's Prisma branch: something on our side could not be read, so
// retrying will not clear it and the seller is owed a sentence that says so. A raw
// `data.message || "Try again in a moment"` prints the retry prompt for it whenever the body carries
// no words of its own, which is the same defect five seller surfaces were converted off - and this
// screen sat outside that cut, so it kept the sixth copy.
//
// Three cases, because the reader has three answers: the server's own sentence when it sent one, the
// package's dead-end sentence when the code says a retry cannot help, and the retry prompt for a
// failure that is genuinely transient.
import { render, screen, cleanup } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  __esModule: true,
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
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

import { RECORD_UNREADABLE_MESSAGE } from "@packages/error-handler/unreadable-record";
import http from "apps/seller-ui/src/utils/axiosInstance";
import HelpRequestsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/help-requests/page";

const api = http as any;
const FALLBACK = "Could not load your help requests. Try again in a moment.";

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => cleanup());

it("prints the server's own sentence for a refusal that carries one", async () => {
  const serverSays = "This shop's help queue could not be read, so nothing here can be shown.";
  api.get.mockRejectedValue({
    response: { status: 409, data: { code: "RECORD_UNREADABLE", message: serverSays } },
  });

  render(<HelpRequestsPage />);

  expect(await screen.findByText(new RegExp(serverSays))).toBeTruthy();
  // The defect this row is: the fallback printed instead, and it invites the retry that cannot work.
  expect(screen.queryByText(new RegExp(FALLBACK))).toBeNull();
});

it("prints the dead-end sentence when the code says a retry cannot clear it, even with no words", async () => {
  api.get.mockRejectedValue({ response: { status: 409, data: { code: "RECORD_UNREADABLE" } } });

  render(<HelpRequestsPage />);

  expect(await screen.findByText(new RegExp(RECORD_UNREADABLE_MESSAGE.slice(0, 40)))).toBeTruthy();
  expect(screen.queryByText(new RegExp(FALLBACK))).toBeNull();
});

it("still prints the retry prompt for a failure that is transient", async () => {
  api.get.mockRejectedValue({ response: { status: 500, data: {} } });

  render(<HelpRequestsPage />);

  expect(await screen.findByText(new RegExp(FALLBACK))).toBeTruthy();
});
