/**
 * @jest-environment jsdom
 */
// The line under a held order: what a person reads, and which order it is about.
//
// The layout half of this (the note pinned to the visible width of the table, so
// the sideways scroll at 1024 cannot clip it) is measured in the render, not
// here: jsdom has no layout, so a spec that asserted widths would assert zeroes.
// What is pinned here is the text: the order id first, the sentence in the
// operator's words, the code and the case on the origin line, and nothing at all
// on an order whose release was not refused.
import { render, screen, cleanup } from "@testing-library/react";

import ReleaseRefusalNote from "../../apps/admin-ui/src/app/dashboard/orders/ReleaseRefusalNote";

afterEach(cleanup);

const HELD = {
  id: "6512a1b2c3d4e5f607182901",
  releaseRefusedReason: "earning_unknown",
  releaseRefusedCaseId: "6512a1b2c3d4e5f607182944",
  releaseRefusedAt: "2026-12-08T19:12:00.000Z",
};

// The note is laid out inside the table that scrolls it sideways, so it is
// rendered inside one here too: the component finds the scroll container through
// the table, and a render without a table would exercise a different branch.
const renderInTable = (order: any) =>
  render(
    <div className="overflow-auto">
      <table>
        <tbody>
          <tr>
            <td colSpan={8}>
              <ReleaseRefusalNote order={order} />
            </td>
          </tr>
        </tbody>
      </table>
    </div>,
  );

describe("the note under a held order", () => {
  it("says which order it is about, before anything else", () => {
    const { container } = renderInTable(HELD);

    // Several notes can be on one screen, and a person whose eye lands on a strip
    // should not have to look up a row to know which order it belongs to.
    expect(screen.getByText("#182901")).toBeTruthy();
    expect(container.textContent?.trim().startsWith("#182901")).toBe(true);
  });

  it("says the money is held, why, and which case and moment asked", () => {
    const { container } = renderInTable(HELD);
    const text = container.textContent ?? "";

    expect(text).toContain("Money held");
    expect(text).toContain("no platform fee is recorded on this order");
    expect(text).toContain("case #182944");
    expect(text).toMatch(/8 Dec 2026/);
    // A reason the sentence explains needs no code beside it.
    expect(text).not.toContain("code:");
    expect(text).not.toContain("earning_unknown");
  });

  it("says the screen does not recognise an unknown reason, and keeps the code for whoever chases it", () => {
    const { container } = renderInTable({
      ...HELD,
      releaseRefusedReason: "release_refused_because_the_platform_fee_was_never_recorded",
    });
    const text = container.textContent ?? "";

    expect(text).toContain(
      "Refused for a reason this screen does not recognise yet, so no control on this screen releases the money.",
    );
    expect(text).toContain("code: release_refused_because_the_platform_fee_was_never_recorded");
    // The code is on the origin line, not standing in for the sentence.
    expect(text.indexOf("code:")).toBeGreaterThan(text.indexOf("does not recognise"));
  });

  it("draws nothing on an order whose release was not refused", () => {
    const { container } = renderInTable({
      id: "6512a1b2c3d4e5f607182905",
      releaseRefusedReason: null,
      releaseRefusedCaseId: null,
      releaseRefusedAt: null,
    });

    expect(container.textContent).toBe("");
  });
});
