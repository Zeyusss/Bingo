// Row 957: the attempt line contradicted the count printed beside it.
//
// `waitedFor` answers "not attempted yet" for a stamp that is absent, unparseable, or older than the
// order, and the row appended the count after it - so a row read "not attempted yet · 4 attempts"
// directly under the sentence "Automatic retries have not settled this refund after 4 attempts".
//
// The count is the fact that survives a missing stamp: the attempts wrote it, while the stamp is one
// column an older build may not have filled. So the line reads both, and where they disagree it says
// what is actually true - attempts happened, and their time is not on record.
import { lastAttemptLine, waitedFor } from "../../apps/admin-ui/src/utils/refund-queue";

const row = (over: Record<string, any> = {}) => ({
  refundLastAttemptAt: null,
  createdAt: "2026-12-10T10:00:00Z",
  refundAttempts: 0,
  ...over,
});

it("does not claim nothing was tried when the count says it was", () => {
  const line = lastAttemptLine(row({ refundLastAttemptAt: null, refundAttempts: 4 }));

  // The mutation that decides this case: put the stamp-only label back and this reads
  // "last attempt not attempted yet · 4 attempts".
  expect(line).not.toContain("not attempted yet");
  expect(line).toContain("4 attempts");
  expect(line).toContain("no attempt time on record");
});

it("says the same when the stamp is unparseable, and when it is older than the order", () => {
  const broken = lastAttemptLine(row({ refundLastAttemptAt: "not-a-date", refundAttempts: 2 }));
  const beforeTheOrder = lastAttemptLine(
    row({ refundLastAttemptAt: "2026-12-01T10:00:00Z", createdAt: "2026-12-10T10:00:00Z", refundAttempts: 2 }),
  );

  expect(broken).toContain("2 attempts");
  expect(broken).not.toContain("not attempted yet");
  expect(beforeTheOrder).toContain("2 attempts");
  expect(beforeTheOrder).not.toContain("not attempted yet");
});

it("still says nothing was tried when nothing was", () => {
  // The other direction: a row with no count and no stamp is a row nobody has tried, and the line
  // must keep saying so.
  expect(lastAttemptLine(row({ refundAttempts: 0 }))).toBe("last attempt not attempted yet");
  expect(lastAttemptLine(row({ refundAttempts: undefined as any }))).toBe("last attempt not attempted yet");
});

it("keeps the ordinary line when the stamp and the count agree", () => {
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const line = lastAttemptLine(row({ refundLastAttemptAt: twoDaysAgo, refundAttempts: 3 }));

  expect(line).toBe("last attempt 2 days ago \u00b7 3 attempts");
  // One attempt is not "1 attempts".
  expect(lastAttemptLine(row({ refundLastAttemptAt: twoDaysAgo, refundAttempts: 1 }))).toBe(
    "last attempt 2 days ago \u00b7 1 attempt",
  );
});

it("keeps the floor the stamp already had", () => {
  // The floor lives in `waitedFor` and is unchanged; this pins that the new line reads it rather
  // than a second copy of the rule.
  expect(waitedFor("2026-12-01T10:00:00Z", "2026-12-10T10:00:00Z")).toBe("not attempted yet");
});
