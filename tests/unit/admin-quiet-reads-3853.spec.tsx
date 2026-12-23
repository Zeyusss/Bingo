/**
 * @jest-environment jsdom
 */
// Row 3853: the admin console's other unquiet reads, one pass.
//
// Fourteen files at the base of #2667 called `axiosInstance.get` from a `useQuery` with no
// `quiet`. That cut marked the sidebar's unread poll; this one marks the reads whose failure the
// surface already reports in place, which is the same rule the refund queue follows: the page
// draws its own box, so the shared toast printed the same failure once per attempt beside it and
// could not say which of the page's reads it was about.
//
// The reads deliberately left loud are the ones an admin asked for and is waiting on - the
// orders, payments, products, events, chats, verifications and withdrawals queues and the blogs
// and reports lists. A failed read there is the answer to their action, so it is theirs to hear.
//
// Two reads that belong in the first group are not here: the abandonment funnel and the
// stuck-shops block both draw their own failed state, and both files carry type debt that predates
// this cut. The typecheck arm reclassifies that debt as this branch's the moment the file is
// touched, so they are held for a row of their own rather than smuggled in behind a flag.
//
// The pin is the shape the reviewer asked for on #2667: the config must carry the flag where this
// console's `get` accepts it, and must not carry a bare top-level `quiet`. What rules that spelling
// out is the type, not the plumbing: the config type carries the flag only under `requestOptions`,
// so a top-level one is a type error even though the request manager would still put it on the
// request the interceptor reads.
import React from "react";
import { render, renderHook, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock("next/navigation", () => ({
  usePathname: () => "/dashboard",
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

import { CommissionRateCard } from "../../apps/admin-ui/src/app/shared/components/CommissionRateCard";
import { WithdrawalMinimumCard } from "../../apps/admin-ui/src/app/shared/components/WithdrawalMinimumCard";
import SecurityPage from "../../apps/admin-ui/src/app/dashboard/security/page";
import useAdmin from "../../apps/admin-ui/src/hooks/useAdmin";

const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, refetchInterval: false } } });

const wrap = (ui: React.ReactElement) => {
  const qc = client();
  render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
  return qc;
};

const configFor = async (url: string) => {
  await waitFor(() => expect(getMock.mock.calls.some((c) => String(c[0]).includes(url))).toBe(true));
  const call = getMock.mock.calls.find((c) => String(c[0]).includes(url))!;
  const config = call[1];
  expect(config).toMatchObject({ requestOptions: { quiet: true } });
  // A bare `quiet` is not the spelling this console's `get` accepts: the config type carries the
  // flag only under `requestOptions`, so a top-level one is a type error even though the request
  // manager would still put it on the request the interceptor reads.
  expect(config.quiet).toBeUndefined();
  return config;
};

beforeEach(() => {
  getMock.mockImplementation(async () => ({ data: { success: true, shops: [], count: 0 } }));
});

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

it("marks the commission rate card's read quiet", async () => {
  wrap(<CommissionRateCard />);
  await configFor("/admin/api/platform-fee-rate");
});

it("marks the withdrawal minimum card's read quiet", async () => {
  wrap(<WithdrawalMinimumCard />);
  await configFor("/admin/api/withdrawal-minimum");
});

it("marks the security page's status read quiet", async () => {
  wrap(<SecurityPage />);
  await configFor("/api/admin-mfa/status");
});

it("marks the session read quiet", async () => {
  const qc = client();
  renderHook(() => useAdmin(), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    ),
  });
  await configFor("/api/logged-in-admin");
});
