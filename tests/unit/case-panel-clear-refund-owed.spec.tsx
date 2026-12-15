/**
 * @jest-environment jsdom
 */
// The panel's half of the clear: a figure the order records as still owed can be withdrawn,
// and the control that does it is only on the screen when there is a figure to withdraw.
//
// What these cases hold, in the order they matter: no figure, no control - the route refuses a
// row that records none, and a button whose only outcome is a refusal is worse than no button.
// A figure, a confirm step that posts nothing until it is confirmed - this removes a money
// figure from the record. And a refusal from the route shown as the route wrote it, because its
// sentence names the recorded figure and the figure the order would claim without it, which is
// the only thing on the screen that tells an operator what to do next.
//
// The case that would go red on the regression this cut exists to prevent: with the confirm step
// removed, the click posts on the first press, and the second case fails on `postMock` having
// been called before the confirmation.
import React from "react";
import { readFileSync } from "fs";
import { join } from "path";
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: (...args: any[]) => postMock(...args),
    put: jest.fn(),
  },
}));

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

const caseRow = (extra: any = {}) => ({
  id: "case-1",
  refundStatus: null,
  decidedAt: "2026-12-09T06:00:00.000Z",
  ...extra,
});

const panelBody = (owedMinor: number | null, extra: any = {}) => ({
  data: {
    case: caseRow(),
    refundSettledMinor: 0,
    refundSettledBaseMinor: null,
    orderRefundStatus: null,
    orderRefundOwedMinor: owedMinor,
    ...extra,
  },
});

// The order id and the case id are DIFFERENT here, and that is the whole point. Every case in
// this file used to mount with the order id equal to the case row's id, so an assertion that the
// request named "case-1" could not tell which of the two the panel had used - and the clear went
// out with the order id, which the route answers with "That case does not exist." The fixture was
// the reason a wrong id passed for months of green runs.
const ORDER_ID = "order-9";
const CASE_ID = "case-1";
const PANEL = join(__dirname, "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel.tsx");

const mount = async (orderId: string = ORDER_ID) => {
  render(React.createElement(CaseRefundPanel, { orderId, orderRef: "Order #000001" }));
  await waitFor(() => expect(getMock).toHaveBeenCalled());
};

const heading = () => screen.queryByText("The amount this order still owes");

it("draws no control when the order records no figure", async () => {
  getMock.mockResolvedValue(panelBody(null));
  await mount();

  await waitFor(() => expect(heading()).toBeNull());
});

it("posts nothing until the clear is confirmed, then names the case", async () => {
  getMock.mockResolvedValue(panelBody(30_00));
  postMock.mockResolvedValue({ data: { cleared: true, clearedMinor: 30_00 } });
  await mount();

  await waitFor(() => expect(heading()).toBeTruthy());
  fireEvent.click(screen.getByText("Clear the recorded amount"));
  expect(postMock).not.toHaveBeenCalled();

  // The confirm step says what the click does, and it is the only thing between the button and
  // the write.
  expect(screen.getByText(/It does not set it to zero/)).toBeTruthy();
  fireEvent.click(screen.getByText("Yes, clear the figure"));

  await waitFor(() => expect(postMock).toHaveBeenCalled());
  // The case's id, not the order's. With the two ids equal - which is how this fixture was mounted
  // until now - `not.toContain(ORDER_ID)` is unsatisfiable for a correct implementation: it can
  // only pass when the implementation is wrong. So the old fixture did not merely weaken the
  // assertion, it made the second half of it impossible to write.
  expect(postMock.mock.calls[0][0]).toBe(`/order/api/cases/${CASE_ID}/clear-refund-owed`);
  expect(postMock.mock.calls[0][0]).not.toContain(ORDER_ID);
});

it("builds every case URL in one place, so no call site is left to get the id wrong", () => {
  // This case exists because the previous shape of it was defeated. It used to assert that every
  // `axiosInstance.post(`/order/api/cases/${...}` used `row.id`, and the reviewer escaped it twice
  // with ordinary refactors: a concatenated URL
  // (`"/order/api/cases/" + orderId + "/clear-lines"`) and a hoisted one
  // (`const url = `/order/api/cases/${orderId}/x`; axiosInstance.post(url)`). Both leave a regex
  // over call sites green, because it is looking for a backtick right after the open paren.
  //
  // So the panel builds the URL in exactly one function, `caseWrite`, whose parameter is a row -
  // and no raw write may carry a case URL anywhere in the file. That closes concatenation, hoisting
  // and `request({ url })` together, because there is no call site left to shape.
  const source = readFileSync(PANEL, "utf8");

  // Every raw write in the file lives inside `caseWrite` - no exceptions, no call sites. A raw
  // write anywhere else is what both of the reviewer's escapes needed: a concatenated URL is
  // another `axiosInstance.post(`, and a hoisted URL still has to be posted somewhere.
  //
  // The first shape of this was a slice comparison - the writes in the file against the writes in
  // a slice running to the component - and the money reviewer showed it had a hole: a second
  // helper defined in the gap just above the component sat inside the slice, so the two counts
  // still matched. A count of the helper's own two calls (the ternary arms) plus an index check
  // against the helper's statement closes the gap, because a write anywhere else makes the count
  // three.
  const helperStart = source.indexOf("const caseWrite =");
  const helperEnd = source.indexOf(";\n", helperStart);
  const helperBody = source.slice(helperStart, helperEnd);
  const allWrites = source.match(/axiosInstance\.(?:post|put|patch|delete)\(/g) || [];
  expect(allWrites).toHaveLength(2);
  const writeIndexes = [...source.matchAll(/axiosInstance\.(?:post|put|patch|delete)\(/g)].map(
    (match) => match.index ?? -1,
  );
  expect(writeIndexes.every((at) => at > helperStart && at < helperEnd)).toBe(true);
  // ...and those build the case URL from the row, which is the only place the id is read.
  expect(helperBody).toContain("`/order/api/cases/${row.id}/${action}`");

  // `request({ method: "post", url })` is the third shape a call-site reader would miss, so it is
  // named rather than left to the count above.
  expect(source.match(/axiosInstance\.request\([\s\S]*?\/order\/api\/cases\//g) || []).toEqual([]);

  // One place, and it takes a row rather than an id string: a plain order id does not type-check.
  expect(source).toContain("const caseWrite = (row: Pick<CaseRow, \"id\">, action: string");

  // And the call sites use it, so the helper is not a decoy beside raw writes. The panel has six
  // case writes: settle-refund, reopen, and the clear plus three decision arms.
  const uses = source.match(/caseWrite\(/g) || [];
  expect(uses.length).toBeGreaterThanOrEqual(5);
});

it("removes the control and says what happened once the figure is cleared", async () => {
  getMock.mockResolvedValue(panelBody(30_00));
  postMock.mockResolvedValue({ data: { cleared: true, clearedMinor: 30_00 } });
  await mount();

  await waitFor(() => expect(heading()).toBeTruthy());
  fireEvent.click(screen.getByText("Clear the recorded amount"));
  fireEvent.click(screen.getByText("Yes, clear the figure"));

  await waitFor(() => expect(heading()).toBeNull());
  expect(screen.getByRole("status").textContent).toContain("was cleared");
});

it("shows the route's refusal as it was written, and leaves the control in place", async () => {
  getMock.mockResolvedValue(panelBody(30_00));
  const refusal =
    "This order's refund is still live, so the 30.00 EGP recorded here is what the queue prices from.";
  postMock.mockRejectedValue({ response: { data: { message: refusal } } });
  await mount();

  await waitFor(() => expect(heading()).toBeTruthy());
  fireEvent.click(screen.getByText("Clear the recorded amount"));
  fireEvent.click(screen.getByText("Yes, clear the figure"));

  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(refusal));
  // A refusal is not a clear: the figure is still there, so the control still is too.
  expect(heading()).toBeTruthy();
});
