// The admin's case timeline prints one line per case event, chosen by the event's kind. The
// provider-failure path used to write `refund_failed` for two different facts: a provider that
// answered "no refund" and a call that threw, where nobody knows whether the money moved. The
// line for `refund_failed` says "The refund failed at the payment provider", which is false for
// the second, so the unknown case now writes its own kind and this pins the words it gets.
import { eventWords } from "../../apps/admin-ui/src/utils/case-words";

describe("the admin's words for a refund the provider never answered", () => {
  it("says the answer could not be read, and never that the refund failed", () => {
    const words = eventWords("refund_unverified");
    expect(words).toBe("The provider could not be read, so whether the refund went through is unknown");
    expect(words).not.toMatch(/failed/i);
  });

  it("keeps the failed wording for a provider that did answer", () => {
    expect(eventWords("refund_failed")).toBe("The refund failed at the payment provider");
  });

  it("still prints an unknown kind rather than a blank, so the log has no invisible gaps", () => {
    expect(eventWords("something_new")).toBe("something new");
    expect(eventWords(null)).toBe("An entry with no kind");
  });
});
