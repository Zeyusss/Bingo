/**
 * @jest-environment jsdom
 */
// A state line took a grid cell of its own, so it pushed everything after it one place along.
//
// Measured on the rendered page at master 3bea9c9d at 1024 and 1280 with a state line present:
// the line sat at x=329 y=734 h=64, "Add another destination" jumped to x=660 y=738, "Archive
// this destination" dropped to x=329 y=822 and the amount field moved to x=660. Without a line
// the two links shared a row. Each amber span was a direct child of the grid, and a grid item
// is a cell whatever it contains, so the layout depended on the state of the account rather
// than on the width.
//
// jsdom lays nothing out, so this case cannot assert a position - it asserts the structure that
// decides the position: the picker and every line about the chosen account share one cell, and
// the grid's children are the same set whether a line prints or not. The position itself is
// measured on the built page.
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

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const destination = (over: Record<string, any> = {}) => ({
  id: "dest-1",
  type: "instant_bank",
  masked: "•••• 4321",
  holderName: "Zeyad Ali",
  verifiedStatus: "verified",
  payableAfter: null,
  capability: { state: "live", payable: true, reason: null },
  remainingTodayMinor: null,
  remainingThisMonthMinor: null,
  ...over,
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

// The grid the picker sits in: two columns from lg, and the only one on the page.
const gridOf = (element: Element | null): HTMLElement | null => {
  let node: Element | null = element;
  while (node && !String((node as HTMLElement).className ?? "").includes("lg:grid-cols-2")) {
    node = node.parentElement;
  }
  return node as HTMLElement | null;
};

afterEach(() => {
  cleanup();
  http.get.mockReset();
});

it("keeps the picker and its state line in one cell, so a line cannot add a grid item", async () => {
  serve([
    destination({
      capability: { state: "rail_closed", payable: false, reason: "This destination cannot be paid yet." },
    }),
  ]);
  renderPage();

  // A state line really is on the screen in this render, or the case proves nothing.
  const line = await screen.findByText(/This destination cannot be paid yet\./);
  const select = screen.getByRole("combobox");

  // One cell holds both: the line and the picker share a parent, and that parent is the grid's
  // child rather than a sibling of the picker inside the grid.
  expect(line.parentElement).toBe(select.closest("label")?.parentElement);
  const cell = line.parentElement!;
  const grid = gridOf(cell);
  expect(grid).not.toBeNull();
  expect(Array.from(grid!.children)).toContain(cell);
});

it("leaves no span as a direct child of the grid, which is what took a cell of its own", async () => {
  // The defect's signature, stated directly: a state line was a `span` that was a grid item.
  // Counting children instead would also count the archive control, which renders on its own
  // condition and has nothing to do with this - so the assertion names the shape that was wrong
  // rather than a number that moves for other reasons.
  serve([
    destination({
      capability: { state: "rail_closed", payable: false, reason: "This destination cannot be paid yet." },
    }),
  ]);
  renderPage();
  await screen.findByText(/This destination cannot be paid yet\./);

  const grid = gridOf(screen.getByRole("combobox"))!;
  const directSpans = Array.from(grid.children).filter((child) => child.tagName === "SPAN");
  expect(directSpans.map((span) => span.textContent?.slice(0, 40))).toEqual([]);
});

it("keeps the two destination links in one cell, under the picker and beside the amount", async () => {
  // The second half of the defect, measured after the first fix: the picker's cell became one
  // grid item and taller than a field, so "Add another destination" took the right column of the
  // first row and the archive fell into the next row on its own - the same fault one level down.
  // The picker spans both columns now, and the amount and the two links share the row under it.
  serve([
    destination({
      capability: { state: "rail_closed", payable: false, reason: "This destination cannot be paid yet." },
    }),
  ]);
  renderPage();

  // Wait for the read to land before reading the cell. The add button's label is the same
  // whether the destinations have arrived or not - that is what makes it honest - so it no
  // longer tells this case that the list came back; the picker's rows do, and the archive
  // control this case compares against only exists once a destination is selected.
  await waitFor(() => expect(screen.getByRole("option", { name: /4321/ })).toBeTruthy());
  const add = screen.getByRole("button", { name: /^Add / });
  const grid = gridOf(add)!;

  // Both links, one parent, and that parent is a grid cell rather than a wrapper around the grid.
  const archive = Array.from(grid.querySelectorAll("button, [role='button']")).find((node) =>
    /^Archive /.test((node.textContent ?? "").trim()),
  );
  expect(archive).toBeTruthy();
  expect(add.parentElement).toBe(archive!.parentElement);
  expect(add.parentElement).not.toBe(grid);
  expect(Array.from(grid.children)).toContain(add.parentElement);

  // And the amount is a cell of its own beside them, not below the links.
  const amountLabel = screen.getByText("How much").closest("label")!;
  expect(Array.from(grid.children)).toContain(amountLabel);
});

it("gives the two links the whole row at lg, where the right cell is narrower than they are", async () => {
  // Measured on the built page: at 1024 the right cell runs x=660 to x=975 - 315 wide - and the
  // two controls measure 169 and 165 with a 16px gap, so a shared cell wrapped them and they
  // stacked (y=531 and y=584). The class is pinned because it is the arithmetic, not a taste:
  // the row is theirs until xl, where the right cell is wide enough for both.
  serve([destination()]);
  renderPage();

  // Same wait, for the same reason: the label no longer distinguishes a loaded page.
  await waitFor(() => expect(screen.getByRole("option", { name: /4321/ })).toBeTruthy());
  const add = screen.getByRole("button", { name: /^Add / });
  const container = add.parentElement!;
  expect(String(container.className).split(/\s+/)).toContain("lg:col-span-2");
  expect(String(container.className).split(/\s+/)).toContain("xl:col-span-1");
});
