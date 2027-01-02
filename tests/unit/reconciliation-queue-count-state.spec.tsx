/**
 * @jest-environment jsdom
 */
// The queue's footer told a reader two things about the same unanswered read: "Reading the queue..."
// in the table, and "0 orders waiting" underneath it. `total` starts at zero, so a read that had not
// answered printed a count anyway - and on a paused read, which never resolves, that is the only
// thing an operator sees, saying the queue is empty when nothing has answered.
//
// These cases fail both ways, which is the point: a footer that hides its count whenever the read is
// uninteresting reds the empty and settled arms, and the old unconditional line reds the three
// unanswered ones.
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/reconciliation",
}));
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("apps/admin-ui/src/utils/adminStepUp", () => ({
  __esModule: true,
  useAdminStepUp: () => ({ ensure: jest.fn(async () => true), asking: false }),
  withStepUp: (fn: unknown) => fn,
}));

import { queueCountSentence } from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";

const countPattern = /\d+ orders? waiting/;

describe("the queue footer's count", () => {
  it("prints no count while the read has not answered, and says so", () => {
    for (const state of ["reading", "paused"] as const) {
      const sentence = queueCountSentence(state, 0, 0);
      expect({ state, count: countPattern.test(sentence) }).toEqual({ state, count: false });
      expect(sentence).toContain("has not been read");
      // The sentence an operator needs: nothing here says the queue is empty.
      expect(sentence).toContain("Nothing here says the queue is empty");
    }
  });

  it("prints no count when the read failed, and says that instead", () => {
    const sentence = queueCountSentence("failed", 0, 0);
    expect(countPattern.test(sentence)).toBe(false);
    expect(sentence).toContain("could not be read");
  });

  it("still prints zero for a queue that answered empty", () => {
    // The half a guard that simply hid the footer would have broken: an empty queue is a fact.
    expect(queueCountSentence("empty", 0, 0)).toBe("0 orders waiting");
  });

  it("prints the settled count, in the singular where it belongs", () => {
    expect(queueCountSentence("settled", 1, 0)).toBe("1 order waiting");
    expect(queueCountSentence("settled", 7, 0)).toBe("7 orders waiting");
  });

  it("keeps the skipped clause on a page that skipped rows", () => {
    expect(queueCountSentence("settled", 7, 2)).toContain("2 on this page skipped");
  });
});
