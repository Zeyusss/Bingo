/**
 * @jest-environment jsdom
 */
// Row 3878: #2673 landed claiming the two settings cards report a failed read at once, and on the
// running stack they still spun and printed at t+5s with the intercepted hit count unchanged. The
// layer that cut missed is the console's request manager: it repeats a failed read on its own, the
// query stays pending through those repeats, `isLoading` stays true, and the card's first arm never
// leaves. And the option that should have stopped it could not: the check was
// `request.retryCount < (options.retries || this.MAX_RETRIES)`, so `retries: 0` became `0 || 3`.
//
// What this file can and cannot pin, stated because the last cut failed exactly here: the manager
// reaches the axios instance through `await import('./axiosInstance')`, and jest refuses a dynamic
// import without --experimental-vm-modules (the note at the top of refresh-rejection-parity.spec.ts
// says the same thing about the same file). So a unit case cannot send a request through the
// manager's queue and watch it repeat. Three things are pinned instead, and the repeat itself is
// the verifier's probe on the running stack:
//
//   1. the resolved count, as a function: an explicit zero is zero, an absent option is the default,
//      and a caller's own number is theirs;
//   2. that the queue's retry decision consumes that function rather than testing the option for
//      truthiness, which is the line the zero fell through;
//   3. that both cards ask for zero in the same bag they already ask for `quiet` in.
import fs from "fs";
import path from "path";
import { render, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/payments",
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}));
jest.mock("apps/admin-ui/src/utils/adminStepUp", () => ({
  __esModule: true,
  useAdminStepUp: () => ({ ensure: jest.fn() }),
  withStepUp: (_ensure: unknown, run: () => Promise<unknown>) => run(),
}));

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...a: any[]) => getMock(...a),
    post: jest.fn(),
    patch: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
  },
  setLoggingOut: jest.fn(),
}));

import { resolveRetries } from "../../apps/admin-ui/src/utils/requestManager";
import { CommissionRateCard } from "../../apps/admin-ui/src/app/shared/components/CommissionRateCard";
import { WithdrawalMinimumCard } from "../../apps/admin-ui/src/app/shared/components/WithdrawalMinimumCard";

const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, refetchInterval: false } } });

const renderCard = (ui: React.ReactElement) =>
  render(<QueryClientProvider client={client()}>{ui}</QueryClientProvider>);

/** The options a card hands the request manager, read off the call it made. */
const requestOptionsFor = async (url: string) => {
  await waitFor(() => expect(getMock.mock.calls.some((c) => String(c[0]).includes(url))).toBe(true));
  const call = getMock.mock.calls.find((c) => String(c[0]).includes(url))!;
  return call[1]?.requestOptions;
};

beforeEach(() => {
  getMock.mockReset();
  getMock.mockResolvedValue({ data: {} });
});

afterEach(cleanup);

describe("an explicit zero is a count, not a missing value", () => {
  it("repeats zero times when the caller asks for zero", () => {
    expect(resolveRetries({ retries: 0 }, 3)).toBe(0);
  });

  it("falls back to the manager's default when the caller asks for nothing", () => {
    expect(resolveRetries({}, 3)).toBe(3);
    expect(resolveRetries({ retries: undefined }, 3)).toBe(3);
  });

  it("keeps a caller's own number", () => {
    expect(resolveRetries({ retries: 2 }, 3)).toBe(2);
    expect(resolveRetries({ retries: 5 }, 3)).toBe(5);
  });

  it("never answers with a negative count", () => {
    expect(resolveRetries({ retries: -2 }, 3)).toBe(0);
  });
});

describe("the queue's decision reads the resolved count", () => {
  const manager = fs.readFileSync(
    path.join(__dirname, "../../apps/admin-ui/src/utils/requestManager.ts"),
    "utf8",
  );

  it("compares against the resolved number rather than the raw option", () => {
    // The line the zero fell through: `options.retries || this.MAX_RETRIES`. A resolver call is
    // what makes an explicit zero survive, and this is the assertion that keeps the resolver wired
    // to the loop rather than exported and left beside it.
    expect(manager).toMatch(/request\.retryCount < resolveRetries\(options, this\.MAX_RETRIES\)/);
    expect(manager).not.toMatch(/request\.retryCount < \(options\.retries \|\|/);
  });
});

describe("both settings cards ask for no repeats", () => {
  it("carries the count on the commission card's read, beside the quiet flag", async () => {
    renderCard(<CommissionRateCard />);
    expect(await requestOptionsFor("/admin/api/platform-fee-rate")).toEqual({
      quiet: true,
      retries: 0,
    });
  });

  it("carries the count on the withdrawal minimum's read, beside the quiet flag", async () => {
    renderCard(<WithdrawalMinimumCard />);
    expect(await requestOptionsFor("/admin/api/withdrawal-minimum")).toEqual({
      quiet: true,
      retries: 0,
    });
  });
});
