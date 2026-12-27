/**
 * @jest-environment jsdom
 */
// A failed or unusable money request is not a zero, and the caption and the chart say the same
// thing about it.
//
// The card's caption printed "Money moved, by day, net of recorded chargeback losses: 0.00 EGP"
// whenever the money series had not answered, because a failed request and a series of zeroes
// reached the caption as the same value. A seller whose ledger could not be read was told
// nothing had moved, which is a statement about their shop rather than about the request.
//
// Two traps are pinned here because reading the query's flags is not enough on its own. A settled
// query with no error can still carry no payload, or something that is not a series, and neither
// is an answer. And a failed request can still hold points cached from an earlier fetch, so the
// caption and the chart are driven by one decision: if the caption cannot name the series, the
// chart is not given it.
//
// The zero is pinned in the two states where it is true - an answer with no points, and an answer
// whose points are all zero - because a status that renders as a number and a number that renders
// as a status are the same defect from opposite sides.
const captured: { props: any } = { props: null };

jest.mock("@nivo/line", () => ({
  __esModule: true,
  ResponsiveLine: (props: any) => {
    captured.props = props;
    return null;
  },
}));

jest.mock("@nivo/core", () => ({ __esModule: true, ResponsiveLine: () => null }));

const sales = [{ id: "sales", color: "#1a73e8", data: [{ x: "Dec 01", y: 500 }] }];
// The shape the seller service serves for the money series: one entry, its points, its colour.
const cachedMoney = [{ id: "money", color: "#10b981", data: [{ x: "Dec 01", y: -100 }] }];
// What the money query answers for this case: the whole hook, because the component reads its
// state as well as its data.
let moneyHook: any = { data: [], isLoading: false, error: null };
const refetchMoney = jest.fn();

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  __esModule: true,
  useRevenueData: () => ({ data: sales, isLoading: false, error: null, refetch: () => undefined }),
  useMoneyData: () => ({ refetch: refetchMoney, ...moneyHook }),
  useSystemStats: () => ({ data: {}, isLoading: false, error: null, refetch: () => undefined }),
}));

import { render, cleanup, fireEvent } from "@testing-library/react";
import { formatEgp } from "@packages/utils/currency";
import RevenueChart from "../../apps/seller-ui/src/shared/components/dashboard/RevenueChart";

const moneySeries = () =>
  (captured.props?.data ?? []).find((entry: any) => entry.id === "Money moved, by day");

// The sales figure is the control in every state below: the two queries settle independently, so
// what the money half cannot say must never take away what the sales half can.
const SALES_FIGURE = `Sales, by order date, net of refunds: ${formatEgp(500)}`;
const MONEY_PREFIX = "net of recorded chargeback losses: ";

beforeEach(() => {
  captured.props = null;
  moneyHook = { data: [], isLoading: false, error: null };
  refetchMoney.mockClear();
  cleanup();
});

it("says the money request is loading, and shows no figure for it", () => {
  moneyHook = { data: undefined, isLoading: true, error: null };

  const { container } = render(<RevenueChart />);
  const text = container.textContent ?? "";

  expect(text).toContain(SALES_FIGURE);
  expect(text).toContain(`${MONEY_PREFIX}loading`);
  expect(text).not.toContain(`${MONEY_PREFIX}${formatEgp(0)}`);
  expect(moneySeries()).toBeUndefined();
});

it("says the money request failed, and shows no figure for it", () => {
  moneyHook = { data: undefined, isLoading: false, error: new Error("the series request failed") };

  const { container } = render(<RevenueChart />);
  const text = container.textContent ?? "";

  expect(text).toContain(SALES_FIGURE);
  expect(text).toContain(`${MONEY_PREFIX}request failed`);
  expect(text).not.toContain(`${MONEY_PREFIX}${formatEgp(0)}`);
  expect(moneySeries()).toBeUndefined();
});

it("does not plot cached points beside a caption that says the request failed", () => {
  // React Query keeps the last answer while a refetch is failing, so `data` can be present with
  // `error` set. The caption cannot name that series, so the chart is not given it: a line drawn
  // under "unavailable" reads as current money that the card has just said it cannot vouch for.
  moneyHook = { data: cachedMoney, isLoading: false, error: new Error("refetch failed") };

  const { container } = render(<RevenueChart />);
  const text = container.textContent ?? "";

  expect(text).toContain(`${MONEY_PREFIX}request failed`);
  expect(text).not.toContain(`${MONEY_PREFIX}${formatEgp(-100)}`);
  expect(moneySeries()).toBeUndefined();
});

it("shows no figure when the query settled with no error and no payload", () => {
  // The finding this case exists for: no loading flag and no error does not establish a valid
  // response. A hook that answers nothing at all used to fall through to a sum of zero.
  moneyHook = { data: undefined };

  const { container } = render(<RevenueChart />);
  const text = container.textContent ?? "";

  expect(text).toContain(SALES_FIGURE);
  expect(text).toContain(`${MONEY_PREFIX}no usable answer`);
  expect(text).not.toContain(`${MONEY_PREFIX}${formatEgp(0)}`);
  expect(moneySeries()).toBeUndefined();
});

it("shows no figure for a payload that is not a series", () => {
  for (const data of ["oops", [{ id: "money", color: "#10b981" }], [{ id: "money", data: "nope" }]]) {
    captured.props = null;
    moneyHook = { data, isLoading: false, error: null };

    const { container, unmount } = render(<RevenueChart />);
    const text = container.textContent ?? "";

    expect(text).toContain(`${MONEY_PREFIX}no usable answer`);
    expect(text).not.toContain(`${MONEY_PREFIX}${formatEgp(0)}`);
    expect(moneySeries()).toBeUndefined();
    unmount();
  }
});

it("shows a genuine zero when the money series answered with no points, and no line or chip", () => {
  moneyHook = { data: [{ id: "money", color: "#10b981", data: [] }], isLoading: false, error: null };

  const { container } = render(<RevenueChart />);
  const text = container.textContent ?? "";

  expect(text).toContain(`${MONEY_PREFIX}${formatEgp(0)}`);
  expect(text).not.toContain("request failed");
  expect(text).not.toContain("out of date");
  // The answer is a real zero, and it draws nothing: no money line, and no legend chip for a line
  // the reader cannot see. One swatch, the sales series.
  expect(moneySeries()).toBeUndefined();
  expect(container.querySelectorAll("span[aria-hidden='true']")).toHaveLength(1);
});

it("shows a genuine zero, and plots it, when the answer is a series of zeroes", () => {
  // The control: a successful answer whose points are all zero is a shop that moved nothing, and
  // it has to look like that rather than like a missing series.
  const zeroes = [{ x: "Dec 01", y: 0 }, { x: "Dec 02", y: 0 }];
  moneyHook = { data: [{ id: "money", color: "#10b981", data: zeroes }], isLoading: false, error: null };

  const { container } = render(<RevenueChart />);
  const text = container.textContent ?? "";

  expect(text).toContain(`${MONEY_PREFIX}${formatEgp(0)}`);
  expect(text).not.toContain("unavailable");
  expect(moneySeries()).toBeDefined();
  expect(moneySeries().data).toEqual(zeroes);
});

it("shows the total the money series carries when it answered with points", () => {
  moneyHook = {
    data: [{ id: "money", color: "#10b981", data: [{ x: "Dec 01", y: 200 }, { x: "Dec 02", y: -50 }] }],
    isLoading: false,
    error: null,
  };

  const { container } = render(<RevenueChart />);
  const text = container.textContent ?? "";

  // The net, the same arithmetic the chart plots: 200 out and 50 back is 150.
  expect(text).toContain(`${MONEY_PREFIX}${formatEgp(150)}`);
  expect(moneySeries().data).toEqual([{ x: "Dec 01", y: 200 }, { x: "Dec 02", y: -50 }]);
});

it("says it is still loading when the request is pending or paused with no data", () => {
  // A paused first fetch is not a failure and it is not an answer: `isLoading` is false for it
  // because nothing is in flight, so the state has to be read from pending and the fetch status
  // as well. It must not become a zero, and it must not offer a retry that is already coming.
  for (const paused of [
    { data: undefined, isLoading: false, error: null, isPending: true, fetchStatus: "paused" },
    { data: undefined, isLoading: false, error: null, isPending: true, fetchStatus: "fetching" },
  ]) {
    captured.props = null;
    moneyHook = paused;

    const { container, unmount } = render(<RevenueChart />);
    const text = container.textContent ?? "";

    expect(text).toContain(`${MONEY_PREFIX}loading`);
    expect(text).not.toContain(`${MONEY_PREFIX}${formatEgp(0)}`);
    expect(container.querySelector("button")).toBeNull();
    expect(moneySeries()).toBeUndefined();
    unmount();
  }
});

it("shows no figure for a success whose points are not the shape the service sends", () => {
  // A malformed success is the shape that most easily passes for an answer: the request worked,
  // the payload is wrong. A point without an x, or with a y that is not a number, is not a series
  // this card can total, so it names no figure and offers to ask again.
  for (const points of [
    [{ x: "Dec 01", y: "abc" }],
    [{ x: "Dec 01" }],
    [{ y: 100 }],
    [null],
    // Values a coercion would read as zero: the producer sends a number, so neither of these is
    // one, and `Number(y)` would have made both of them a figure.
    [{ x: "Dec 01", y: null }],
    [{ x: "Dec 01", y: "" }],
    [{ x: "Dec 01", y: "100" }],
    [{ x: "", y: 100 }],
  ]) {
    captured.props = null;
    moneyHook = { data: [{ id: "money", color: "#10b981", data: points }], isLoading: false, error: null };

    const { container, unmount } = render(<RevenueChart />);
    const text = container.textContent ?? "";

    expect(text).toContain(`${MONEY_PREFIX}no usable answer`);
    expect(text).not.toContain(`${MONEY_PREFIX}${formatEgp(0)}`);
    expect(container.querySelector("button")).not.toBeNull();
    expect(moneySeries()).toBeUndefined();
    unmount();
  }
});

it("offers a way to ask again after a failed refresh, and it asks", () => {
  moneyHook = { data: cachedMoney, isLoading: false, error: new Error("refetch failed") };

  const { container } = render(<RevenueChart />);

  expect(container.textContent ?? "").toContain(`${MONEY_PREFIX}request failed`);
  const retry = container.querySelector("button");
  // One word on screen, and the same word inside the accessible name so a voice user can say it.
  expect(retry?.textContent).toBe("Retry");
  expect(retry?.getAttribute("aria-label")).toContain("Retry");
  fireEvent.click(retry as HTMLButtonElement);
  expect(refetchMoney).toHaveBeenCalledTimes(1);
});

it("accepts exactly the single series the producer sends", () => {
  // One entry is the shape the service serves, and it is drawn and totalled. Two entries are not
  // something this card can total honestly - the caption names one figure and the chart would
  // draw two lines - so any other shape is no usable answer rather than a guess.
  const first = { id: "money", color: "#10b981", data: [{ x: "Dec 01", y: 200 }] };
  const second = { id: "money-2", color: "#f59e0b", data: [{ x: "Dec 01", y: -50 }] };

  moneyHook = { data: [first], isLoading: false, error: null };
  const single = render(<RevenueChart />);
  expect(single.container.textContent ?? "").toContain(`${MONEY_PREFIX}${formatEgp(200)}`);
  expect(moneySeries()).toBeDefined();
  single.unmount();

  captured.props = null;
  moneyHook = { data: [first, second], isLoading: false, error: null };
  const two = render(<RevenueChart />);
  expect(two.container.textContent ?? "").toContain(`${MONEY_PREFIX}no usable answer`);
  expect(two.container.textContent ?? "").not.toContain(formatEgp(200));
  expect(moneySeries()).toBeUndefined();
});

it("shows no current figure or line while the money data is stale, and offers a refresh", () => {
  // The stale-success arm, which is not the failure arm: nothing went wrong, the dashboard simply
  // stopped asking. A figure that cannot be called current is the defect this card is being fixed
  // for, so it is not shown at all - labelling it would still put yesterday's money where today's
  // goes. The caption says the card is out of date and the card offers to ask again.
  const updatedAt = Date.parse("2026-12-15T09:20:00Z");
  moneyHook = {
    data: [{ id: "money", color: "#10b981", data: [{ x: "Dec 01", y: 200 }] }],
    isLoading: false,
    error: null,
    isStale: true,
    dataUpdatedAt: updatedAt,
  };

  const { container } = render(<RevenueChart />);
  const text = container.textContent ?? "";

  expect(text).toContain(`${MONEY_PREFIX}out of date`);
  expect(text).not.toContain(formatEgp(200));
  expect(text).not.toContain("last updated");
  expect(moneySeries()).toBeUndefined();
  // The sales half is untouched: the two queries settle on their own.
  expect(text).toContain(SALES_FIGURE);
  const refresh = container.querySelector("button");
  expect(refresh?.textContent).toBe("Refresh");
  expect(refresh?.getAttribute("aria-label")).toContain("Refresh");
  fireEvent.click(refresh as HTMLButtonElement);
  expect(refetchMoney).toHaveBeenCalledTimes(1);
});

it("shows a fresh success with no label and no action", () => {
  moneyHook = {
    data: [{ id: "money", color: "#10b981", data: [{ x: "Dec 01", y: 200 }] }],
    isLoading: false,
    error: null,
    isStale: false,
    dataUpdatedAt: Date.parse("2026-12-15T09:20:00Z"),
  };

  const { container } = render(<RevenueChart />);
  const text = container.textContent ?? "";

  expect(text).toContain(`${MONEY_PREFIX}${formatEgp(200)}`);
  expect(text).not.toContain("last updated");
  expect(container.querySelector("button")).toBeNull();
});

it("shows the figure for a paused refetch whose data is still current", () => {
  // A paused refetch on current data is not a missing answer: the request is not failing and what
  // the card holds has not gone stale, so hiding it would be the opposite error. This is why
  // `fetchStatus` is not part of the state - only a first fetch with nothing to show reads as
  // loading.
  moneyHook = {
    data: [{ id: "money", color: "#10b981", data: [{ x: "Dec 01", y: 200 }] }],
    isLoading: false,
    isPending: false,
    isStale: false,
    fetchStatus: "paused",
    error: null,
  };

  const { container } = render(<RevenueChart />);
  const text = container.textContent ?? "";

  expect(text).toContain(`${MONEY_PREFIX}${formatEgp(200)}`);
  expect(moneySeries()).toBeDefined();
});

it("refuses the sales series as money", () => {
  // The endpoint names its arms, and both carry points of the same shape. Checking only that one
  // series arrived would accept the sales arm and print and plot it as money - a current money
  // zero beside the real sales figure, which is a number the seller would read as a fact about
  // their money. The id is checked, so the wrong series is no usable answer.
  moneyHook = {
    data: [{ id: "sales", color: "#1a73e8", data: [{ x: "Dec 01", y: 500 }] }],
    isLoading: false,
    error: null,
  };

  const { container } = render(<RevenueChart />);
  const text = container.textContent ?? "";

  expect(text).toContain(`${MONEY_PREFIX}no usable answer`);
  expect(text).not.toContain(`${MONEY_PREFIX}${formatEgp(500)}`);
  expect(text).not.toContain(`${MONEY_PREFIX}${formatEgp(0)}`);
  expect(moneySeries()).toBeUndefined();
  // The sales half still renders, from its own query.
  expect(text).toContain(SALES_FIGURE);
});

it("gives a legend chip only to a series that draws a line", () => {
  // The empty answer is a real zero and prints one, but it draws nothing: a green "Money moved"
  // chip with no line behind it is a legend entry for something the reader cannot see. The all-zero
  // answer draws a flat line, so it keeps its chip. The chips are the swatch spans, one per series.
  const swatches = (container: HTMLElement) => container.querySelectorAll("span[aria-hidden='true']").length;

  moneyHook = { data: [{ id: "money", color: "#10b981", data: [] }], isLoading: false, error: null };
  const empty = render(<RevenueChart />);
  expect(empty.container.textContent ?? "").toContain(`${MONEY_PREFIX}${formatEgp(0)}`);
  expect(swatches(empty.container)).toBe(1);
  empty.unmount();

  captured.props = null;
  moneyHook = {
    data: [{ id: "money", color: "#10b981", data: [{ x: "Dec 01", y: 0 }, { x: "Dec 02", y: 0 }] }],
    isLoading: false,
    error: null,
  };
  const zeroes = render(<RevenueChart />);
  expect(swatches(zeroes.container)).toBe(2);
  expect(moneySeries()).toBeDefined();
});

it("keeps the control on one line and out of the title's way", () => {
  // At 720 the two-word label broke into three lines against the trend arrow, and the header grew a
  // row. The control does not wrap and does not shrink, and the title block beside it is allowed to
  // give up width instead.
  moneyHook = { data: undefined, isLoading: false, error: new Error("boom") };

  const { container } = render(<RevenueChart />);
  const button = container.querySelector("button") as HTMLButtonElement;

  expect(String(button.className).split(/\s+/)).toContain("whitespace-nowrap");
  expect(String(button.className).split(/\s+/)).toContain("shrink-0");
  // A real button, still reachable: the wrapper it sits in is not the control.
  expect(button.tagName).toBe("BUTTON");
  expect(button.getAttribute("type")).toBe("button");
});

it("keeps each status to one short clause, so the caption does not gain a line at 720", () => {
  // The render showed the card growing a row at 720 because the status wrapped to a third line. The
  // fix is shorter copy, and shorter copy is only pinned by asserting the clause that is gone: a
  // contains() on the short form alone stays green when the long form is restored around it.
  const states: Array<[any, string, string]> = [
    [{ data: undefined, isLoading: false, error: new Error("boom") }, "request failed", "unavailable, the request failed"],
    [{ data: undefined }, "no usable answer", "unavailable, no usable answer"],
    [
      { data: [{ id: "money", color: "#10b981", data: [{ x: "Dec 01", y: 200 }] }], isLoading: false, error: null, isStale: true },
      "out of date",
      "refresh for the current figures",
    ],
  ];

  for (const [hook, sentence, gone] of states) {
    moneyHook = hook;
    const { container, unmount } = render(<RevenueChart />);
    const text = container.textContent ?? "";

    expect(text).toContain(`${MONEY_PREFIX}${sentence}`);
    expect(text).not.toContain(gone);
    unmount();
  }
});
