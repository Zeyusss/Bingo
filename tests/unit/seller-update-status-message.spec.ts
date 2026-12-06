// The seller's delivery control used to throw the route's sentence away and say
// "Failed to update status." for every refusal. Showing the server's message for
// everything is the opposite mistake: a 403 from isSeller is the bare word
// "Forbidden", a 5xx body is "Internal Server Error", and a request that never
// answered has no body at all. Only the route's own refusals are passed through.
import { updateStatusMessage } from "../../apps/seller-ui/src/shared/utils/update-status-message";

describe("updateStatusMessage", () => {
  it("shows the route's refusal, which names the current and next step", () => {
    const error = {
      response: {
        status: 400,
        data: {
          message:
            "Delivery moves one step at a time: this order is Ordered, so the next step is Packed, not Delivered.",
        },
      },
    };
    expect(updateStatusMessage(error)).toContain("the next step is Packed");
  });

  it("shows a 409, which says the order changed underneath", () => {
    expect(
      updateStatusMessage({
        response: { status: 409, data: { message: "The order changed. Reload and try again." } },
      }),
    ).toBe("The order changed. Reload and try again.");
  });

  it("shows a 422 the same way", () => {
    expect(
      updateStatusMessage({ response: { status: 422, data: { message: "Invalid delivery status." } } }),
    ).toBe("Invalid delivery status.");
  });

  // A 403 from isSeller is the bare word "Forbidden" and a 401 that survived a
  // refresh is "Unauthorized ! Token Missing." - both read worse than the plain
  // sentence, so neither is passed through.
  it("keeps the plain sentence for a 403", () => {
    expect(updateStatusMessage({ response: { status: 403, data: { message: "Forbidden" } } })).toBe(
      "Failed to update status.",
    );
  });

  it("keeps the plain sentence for a 401", () => {
    expect(
      updateStatusMessage({ response: { status: 401, data: { message: "Unauthorized ! Token Missing." } } }),
    ).toBe("Failed to update status.");
  });

  it("keeps the plain sentence for a server error", () => {
    expect(
      updateStatusMessage({ response: { status: 500, data: { message: "Internal Server Error" } } }),
    ).toBe("Failed to update status.");
  });

  it("keeps the plain sentence when nothing answered", () => {
    expect(updateStatusMessage({ message: "Network Error" })).toBe("Failed to update status.");
    expect(updateStatusMessage(undefined)).toBe("Failed to update status.");
  });

  it("keeps the plain sentence for a passthrough status with no message in it", () => {
    expect(updateStatusMessage({ response: { status: 409, data: {} } })).toBe("Failed to update status.");
  });
});
