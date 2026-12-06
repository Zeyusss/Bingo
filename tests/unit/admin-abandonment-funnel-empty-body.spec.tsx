// Row 167: the abandonment funnel read every field of the response body without
// checking the body had them. `error || !data` covers a failed request and a
// missing one, but a 2xx whose body is `{}` is neither - error is null and data
// is truthy - so the error card was skipped and `data.funnel.totalCheckoutsStarted`
// threw, taking the whole route down with it. This renders the real component
// with that body and asserts the screen still renders.
//
// Rendered through react-dom/server rather than a DOM: the assertion is about
// what the component outputs for a given body, and that needs no document.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// admin-ui resolves "@/utils/..." through its Next tsconfig, which Jest does not
// read; the real module is loaded under the alias (same as the admin render specs).
jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);

jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
}));

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

const useQueryMock = jest.fn();
jest.mock("@tanstack/react-query", () => ({
  useQuery: (options: any) => useQueryMock(options),
}));

import AbandonmentFunnel from "../../apps/admin-ui/src/app/dashboard/abandoned-carts/AbandonmentFunnel";

const renderWithBody = (body: unknown) => {
  useQueryMock.mockReturnValue({ data: body, isLoading: false, error: null, refetch: jest.fn() });
  return renderToStaticMarkup(<AbandonmentFunnel />);
};

it("renders an empty state for a 200 whose body has no funnel", () => {
  const html = renderWithBody({});

  expect(html).toContain("Order Funnel Analytics (Last 30 Days)");
  expect(html).toContain("No checkout activity in the last 30 days.");
  // Not a zeroed funnel dressed as real data, and not the failure card either:
  // nothing failed, there is simply no funnel in the body.
  expect(html).not.toContain("Checkouts Started");
  expect(html).not.toContain("Failed to load funnel data");
  expect(html).not.toContain("Top Abandoned Products");
});

it("renders a partial funnel instead of crashing one level down", () => {
  const html = renderWithBody({ funnel: { totalCheckoutsStarted: 12 } });

  expect(html).toContain(">12<");
  expect(html).toContain("Checkouts Started");
});

it("shows the failure card for a 2xx that says success:false", () => {
  const html = renderWithBody({ success: false, message: "boom" });

  expect(html).toContain("Failed to load funnel data");
  // An all-zero funnel that reads as real data is the failure mode this avoids.
  expect(html).not.toContain("Checkouts Started");
});

it("renders a body with the funnel but no products list", () => {
  const html = renderWithBody({
    funnel: { totalCheckoutsStarted: 12, totalCompleted: 3, totalAbandoned: 9, conversionRate: 25, abandonmentRate: 75 },
    recovery: { emailsSent: 4, pendingRecovery: 1 },
    revenue: { earned: 100, lost: 40 },
    last7Days: { conversionRate: 20, completed: 2, abandoned: 8 },
  });

  expect(html).toContain(">12<");
  expect(html).toContain(">4<");
  expect(html).not.toContain("Top Abandoned Products");
});
