/**
 * @jest-environment jsdom
 */
// The picker listed three destinations of identical shape, so which of them could take money was
// visible only one at a time: selecting each and reading the lines under the field. The state
// suffix on the option itself is what caused the ellipsis that #1721 removed, so the fact about
// the list belongs on the field's own label, where the control's width cannot cut it.
//
// The rule the label follows, and why: it speaks only when the list is mixed. All payable makes a
// count noise on a field label, and none payable is already said by the amber line under the
// field, which names the reason and the way out.
//
// jsdom lays nothing out, so these cases assert the sentence and its arithmetic rather than a
// position. The position - that the label is on its own line and cannot be ellipsised by the
// select's width - is measured on the built page at 390 and 1280.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));

jest.mock("react-hot-toast", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const payable = (id: string) => ({
  id,
  type: "instant_bank",
  masked: "•••• 4321",
  holderName: "Zeyad Ali",
  verifiedStatus: "verified",
  payableAfter: null,
  capability: { state: "live", payable: true, reason: null },
  remainingTodayMinor: null,
  remainingThisMonthMinor: null,
});

const unpayable = (id: string) => ({
  ...payable(id),
  capability: { state: "rail_closed", payable: false, reason: "This destination cannot be paid yet." },
});

// A rail the picker does not offer at all: it is filtered out of `liveDestinations`, so it must not
// be in the denominator either.
const unsupported = (id: string) => ({
  ...payable(id),
  capability: { state: "unsupported", payable: false, reason: "This rail has been retired." },
});

// Inside its 24-hour cooling window: the rail is open and `payable` stays true, so the rail-only
// count read it as payable while the page prints its cooling sentence under the field.
const cooling = (id: string) => ({
  ...payable(id),
  payableAfter: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
});

// An account whose name check is not recorded. Also `payable: true`, and the page prints the
// verification sentence for it on a live rail.
const unchecked = (id: string) => ({
  ...payable(id),
  verifiedStatus: "pending",
});

const serve = (destinations: any[]) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: { currency: "EGP", availableMinor: 300_000, pendingRequestMinor: 0, withdrawalsOpen: true },
        },
      });
    }
    if (url.includes("/payout-destinations")) return Promise.resolve({ data: { destinations } });
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
};

afterEach(() => {
  cleanup();
  http.get.mockReset();
});

it("counts the ones that cannot be paid yet, in the words the refusal uses", async () => {
  serve([payable("d1"), unpayable("d2"), unpayable("d3")]);
  renderPage();
  // The mixed list is the case the seller could not read before this: three rows, one of which
  // takes money, and the count is the only thing that says so without opening the picker.
  expect(await screen.findByText(/2 of 3 cannot be paid yet/)).toBeTruthy();
});

it("says nothing when every destination can be paid", async () => {
  serve([payable("d1"), payable("d2"), payable("d3")]);
  renderPage();
  // The label has to have rendered before "no count" means anything.
  expect(await screen.findByText(/Where to send it/)).toBeTruthy();
  expect(screen.queryByText(/cannot be paid yet/)).toBeNull();
});

it("says nothing when none of them can be paid, because the amber line already does", async () => {
  serve([unpayable("d1"), unpayable("d2")]);
  renderPage();
  // The line under the field names the reason and the way out; a count beside it would be the
  // same fact said twice.
  expect(await screen.findByText(/This destination cannot be paid yet\./)).toBeTruthy();
  // The count form specifically: the amber line's own sentence contains the same words, so the
  // absence this case is about is the label's "N of M", not the phrase.
  expect(screen.queryByText(/of \d+ cannot be paid yet/)).toBeNull();
});

it("counts a cooling-window destination as one that cannot be paid yet", async () => {
  // The rail is open, so `capability.payable` is true and the rail-only count said "1 of 3" over a
  // list where two could not be paid - and the page prints this row's cooling sentence itself.
  serve([payable("d1"), cooling("d2"), unpayable("d3")]);
  renderPage();
  expect(await screen.findByText(/2 of 3 cannot be paid yet/)).toBeTruthy();
});

it("counts an account whose check is not recorded as one that cannot be paid yet", async () => {
  serve([payable("d1"), unchecked("d2"), unpayable("d3")]);
  renderPage();
  expect(await screen.findByText(/2 of 3 cannot be paid yet/)).toBeTruthy();
});

it("still speaks when the only blocked rows are cooling or unchecked", async () => {
  // The shape that went silent: no rail refusal at all, so a count of the rail alone was zero and
  // the label said nothing on a list mixed in exactly the way a seller cares about.
  serve([payable("d1"), cooling("d2"), unchecked("d3")]);
  renderPage();
  expect(await screen.findByText(/2 of 3 cannot be paid yet/)).toBeTruthy();
});

it("counts only the destinations the picker offers, so a retired rail is not in the denominator", async () => {
  // Three saved rows, one of them a rail the picker filters out. The count has to follow
  // `liveDestinations`, the list the options are drawn from, or the seller reads a denominator
  // that includes a row they cannot select.
  serve([payable("d1"), unpayable("d2"), unsupported("d3")]);
  renderPage();
  expect(await screen.findByText(/1 of 2 cannot be paid yet/)).toBeTruthy();
});
