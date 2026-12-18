/**
 * @jest-environment jsdom
 */
// The panel an operator uses on a case the sweep could not read.
//
// Three things matter on this screen and they are all about not lying: the stored value is shown as
// what it is (absent is not null, and a value that could not be read is not shown as empty), the
// server's refusal is repeated rather than replaced with a generic failure, and there is no control
// that makes a row go away without a repair. The last one is asserted as an absence, because the
// defect this row exists to prevent is a job that goes quiet while the document is still broken.
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/cases",
}));
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

import React from "react";
import { render, waitFor, fireEvent, cleanup } from "@testing-library/react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import UnreadableCasesPanel from "../../apps/admin-ui/src/app/dashboard/cases/UnreadableCasesPanel";

const http = axiosInstance as any;

const incident = (over: Record<string, any> = {}) => ({
  id: "incident-1",
  caseId: "case-1",
  orderId: "order-1",
  field: "helpRequestId",
  step: "due",
  observedAt: "2026-12-15T09:00:00.000Z",
  runId: "run-1",
  storedValue: { value: null, absent: true },
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  http.get.mockResolvedValue({ data: { incidents: [incident()] } });
});

afterEach(cleanup);

it("shows the case, the order, the field and the stored value", async () => {
  const { findByText, getByText } = render(React.createElement(UnreadableCasesPanel));

  expect(await findByText("case-1")).toBeTruthy();
  expect(getByText("open the order")).toBeTruthy();
  expect(getByText("helpRequestId")).toBeTruthy();
  // Absent, not null: the column was never written, and the repair differs with which it is.
  expect(getByText(/absent - the column was never written/)).toBeTruthy();
});

it("says a value could not be read instead of showing it as empty", async () => {
  http.get.mockResolvedValue({
    data: { incidents: [incident({ storedValue: { error: "the stored value could not be read: refused" } })] },
  });
  const { findByText } = render(React.createElement(UnreadableCasesPanel));

  expect(await findByText(/not read: the stored value could not be read/)).toBeTruthy();
});

it("offers a repair and no way to dismiss the row", async () => {
  const { findByText, queryByText } = render(React.createElement(UnreadableCasesPanel));

  expect(await findByText("Record the repair")).toBeTruthy();
  // The absence is the assertion: a dismiss control would turn a permanently red job into a quiet one.
  for (const word of ["Dismiss", "Silence", "Ignore", "Mark resolved"]) {
    expect(queryByText(word)).toBeNull();
  }
});

it("repeats the server's refusal rather than replacing it", async () => {
  http.post.mockRejectedValue({
    response: { data: { message: "the case still does not convert, so there is nothing verified to record" } },
  });
  const { findByText, getByPlaceholderText } = render(React.createElement(UnreadableCasesPanel));

  fireEvent.change(await waitFor(() => getByPlaceholderText(/restored the help request id/)), {
    target: { value: "restored it" },
  });
  fireEvent.click(await findByText("Record the repair"));

  expect(await findByText(/the case still does not convert/)).toBeTruthy();
  // The row stays: the repair was refused, so nothing was closed.
  expect(await findByText("case-1")).toBeTruthy();
});

it("renders a refusal as a refusal, not as body copy", async () => {
  // The reviewer's finding: "the case still does not convert" and "Repair recorded" both rendered as
  // plain text under the row, so telling a failure from a success took reading the sentence. A refusal
  // is now an alert with the same red the failed read uses.
  http.post.mockRejectedValue({
    response: { data: { message: "the case still does not convert, so there is nothing verified to record" } },
  });
  const { findByRole, findByText, getByPlaceholderText } = render(React.createElement(UnreadableCasesPanel));

  fireEvent.change(await waitFor(() => getByPlaceholderText(/restored the help request id/)), {
    target: { value: "restored it" },
  });
  fireEvent.click(await findByText("Record the repair"));

  const alert = await findByRole("alert");
  expect(alert.textContent).toContain("still does not convert");
  expect(alert.className).toContain("red");
});

it("shows the count of closed incidents after the row has left", async () => {
  // The other finding: the confirmation was keyed to the incident id, and the row carrying it left on
  // the reload the handler awaits, so the number was computed, stored and never shown. It now lives
  // above the list, where the reload cannot take it.
  http.post.mockResolvedValue({ data: { success: true, repairEventId: "event-1", closed: 1 } });
  const { findByText, getByPlaceholderText, getByText, queryByText } = render(
    React.createElement(UnreadableCasesPanel),
  );

  fireEvent.change(await waitFor(() => getByPlaceholderText(/restored the help request id/)), {
    target: { value: "restored it" },
  });
  // The next read answers with the row gone, which is what the server closing it looks like.
  http.get.mockResolvedValue({ data: { incidents: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } } });
  fireEvent.click(getByText("Record the repair"));

  // The line names the case it closed: "1 incident closed" on its own reads as the state of the list
  // rather than as the result of the action the operator just took.
  expect(await findByText("Case case-1 repaired. 1 incident closed.")).toBeTruthy();
  await waitFor(() => expect(queryByText("case-1")).toBeNull());
});

it("clears the success line when a later attempt is refused", async () => {
  // Working down the list in the realistic order - the accepted repair first, the refused one second -
  // a panel showing both would say a case was closed while the row just attempted carries a red
  // refusal, and the operator cannot tell whether their refusal counted.
  http.post.mockResolvedValueOnce({ data: { success: true, repairEventId: "event-1", closed: 1 } });
  http.post.mockRejectedValueOnce({
    response: { data: { message: "the case still does not convert, so there is nothing verified to record" } },
  });
  const { findByText, findAllByPlaceholderText, getByText, queryByText } = render(
    React.createElement(UnreadableCasesPanel),
  );

  const [firstField] = await findAllByPlaceholderText(/restored the help request id/);
  fireEvent.change(firstField, { target: { value: "restored it" } });
  // The row survives the reload here, so the second attempt can be made against the same list.
  http.get.mockResolvedValue({ data: { incidents: [incident()], pagination: { page: 1, limit: 20, total: 1, totalPages: 1 } } });
  fireEvent.click(getByText("Record the repair"));
  expect(await findByText("Case case-1 repaired. 1 incident closed.")).toBeTruthy();

  const [secondField] = await findAllByPlaceholderText(/restored the help request id/);
  fireEvent.change(secondField, { target: { value: "restored it again" } });
  fireEvent.click(getByText("Record the repair"));

  await waitFor(() => expect(queryByText("Case case-1 repaired. 1 incident closed.")).toBeNull());
});

it("reloads after a recorded repair, so the row leaves because the server closed it", async () => {
  http.post.mockResolvedValue({ data: { success: true, repairEventId: "event-1", closed: 1 } });
  const { findByText, getByPlaceholderText } = render(React.createElement(UnreadableCasesPanel));

  fireEvent.change(await waitFor(() => getByPlaceholderText(/restored the help request id/)), {
    target: { value: "restored it" },
  });
  fireEvent.click(await findByText("Record the repair"));

  await waitFor(() => expect(http.get).toHaveBeenCalledTimes(2));
  expect(http.post).toHaveBeenCalledWith("/order/api/cases/case-1/repair", { note: "restored it" });
});

it("names the case in the alert, because an interruption has to say which row it is about", async () => {
  // The reviewer's finding on the #1868 delta: the polite line names the case it closed, and the
  // assertive one named nothing. An operator working down the list hears a refusal interrupt and then
  // has to remember which row had focus. The identifier comes first, and it is the one the row shows -
  // `case-1`, not the incident id `incident-1`, which appears nowhere on the screen and so could not
  // be matched to a row by anyone listening.
  http.post.mockRejectedValue({
    response: { data: { message: "the case still does not convert, so there is nothing verified to record" } },
  });
  const { findByRole, findByText, getByPlaceholderText } = render(
    React.createElement(UnreadableCasesPanel),
  );

  fireEvent.change(await waitFor(() => getByPlaceholderText(/restored the help request id/)), {
    target: { value: "restored it" },
  });
  fireEvent.click(await findByText("Record the repair"));

  const alert = await findByRole("alert");
  expect(alert.textContent).toContain("Case case-1:");
  // The server's sentence, whole and unedited, after the identifier: nothing appended to it, nothing
  // summarised, because the page repeating it verbatim is the point of the line.
  expect(alert.textContent?.trim().endsWith(
    "the case still does not convert, so there is nothing verified to record",
  )).toBe(true);
  // The identifier the row shows, not the incident id.
  expect(alert.textContent).not.toContain("incident-1");
  // Still assertive: the prefix is content, and the announcement is still an alert rather than folded
  // into the polite status line, which would make a refusal quiet.
  expect(alert.getAttribute("role")).toBe("alert");
});

// Site 4 of the failed-write cut. The repair's own catch: with no response at all there is nothing
// to read, and the repair may have committed with the reply lost, so the fallback cannot claim
// nothing was changed. Every API response carries a message, so this shape is the only one that
// reaches the fallback - a 500 with a body would pass for the wrong reason.
it("says it could not confirm the repair when the reply never came back", async () => {
  http.post.mockRejectedValue(Object.assign(new Error("Network Error"), { response: undefined }));
  const { findByText, getByText } = render(React.createElement(UnreadableCasesPanel));

  await findByText("case-1");
  fireEvent.change(getByText("What was done").querySelector("input") as HTMLInputElement, {
    target: { value: "restored the id from the opening request" },
  });
  fireEvent.click(getByText("Record the repair"));

  expect(await findByText(/We could not confirm this was recorded/)).toBeTruthy();
  expect(() => getByText(/Nothing has been changed/)).toThrow();
});
