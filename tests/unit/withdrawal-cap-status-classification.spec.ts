// Every withdrawal status, on each clock a cap is counted on, in one table.
//
// The three sets are records keyed by the enum, so a status added to WITHDRAWAL_STATUSES fails to
// compile until someone says whether it counts. That is the guard; this file is the second half of
// it, because a compile error says "decide" and cannot say "you decided this one wrong". The
// failure it exists for is a status that quietly counts nowhere: the cap then under-counts, and the
// route accepts a request the rail refuses at send - the dead end withdrawal-caps.ts records.
// withdrawal-caps.ts builds a Prisma client at module load, and this case reads only its sets.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import {
  CAP_COUNTS,
  COUNTED_TOWARD_CAPS,
  WITHDRAWAL_STATUSES,
  type WithdrawalStatus,
} from "@packages/utils/seller-withdrawal";
import {
  CAP_COUNTS_ON_REQUESTED_AT,
  CAP_COUNTS_ON_SETTLED_AT,
  OPEN_CAP_STATUSES,
  SETTLED_CAP_STATUSES,
} from "../../apps/order-service/src/utils/withdrawal-caps";

const RECORDS: Array<[string, Record<WithdrawalStatus, boolean>]> = [
  ["CAP_COUNTS", CAP_COUNTS],
  ["CAP_COUNTS_ON_REQUESTED_AT", CAP_COUNTS_ON_REQUESTED_AT],
  ["CAP_COUNTS_ON_SETTLED_AT", CAP_COUNTS_ON_SETTLED_AT],
];

describe("the withdrawal statuses, classified on every clock a cap counts on", () => {
  it("answers for every status in the enum and for nothing else", () => {
    for (const [name, record] of RECORDS) {
      expect({ name, keys: Object.keys(record).sort() }).toEqual({
        name,
        keys: [...WITHDRAWAL_STATUSES].sort(),
      });
      for (const status of WITHDRAWAL_STATUSES) {
        expect({ name, status, value: typeof record[status] }).toEqual({ name, status, value: "boolean" });
      }
    }
  });

  it("counts pending and approved on the request's clock, and paid on the settled one", () => {
    expect([...OPEN_CAP_STATUSES]).toEqual(["pending", "approved"]);
    expect([...SETTLED_CAP_STATUSES]).toEqual(["paid"]);
    expect([...COUNTED_TOWARD_CAPS]).toEqual(["pending", "approved"]);
  });

  it("leaves declined and cancelled out of every clock, because neither sent money", () => {
    for (const status of ["declined", "cancelled"] as const) {
      expect({ status, counts: RECORDS.map(([name, record]) => [name, record[status]]) }).toEqual({
        status,
        counts: [
          ["CAP_COUNTS", false],
          ["CAP_COUNTS_ON_REQUESTED_AT", false],
          ["CAP_COUNTS_ON_SETTLED_AT", false],
        ],
      });
    }
  });

  it("leaves failed out of the settled clock as a decision, not an oversight", () => {
    // Nothing in the repository says whether the rail counts an attempt it refused. Counting it
    // would refuse a seller money the rail would pay; leaving it out risks one refused send. The
    // trade is recorded beside the false in withdrawal-caps.ts, and this case is what makes a
    // later change to it deliberate.
    expect(CAP_COUNTS_ON_SETTLED_AT.failed).toBe(false);
    expect(CAP_COUNTS_ON_REQUESTED_AT.failed).toBe(false);
    expect(CAP_COUNTS.failed).toBe(false);
  });

  it("keeps a paid payout off the balance clock, where it would be subtracted twice", () => {
    // The one status the two questions answer differently: the rail has counted it, and the
    // ledger already took it out of the balance.
    expect(CAP_COUNTS_ON_SETTLED_AT.paid).toBe(true);
    expect(CAP_COUNTS.paid).toBe(false);
    expect(CAP_COUNTS_ON_REQUESTED_AT.paid).toBe(false);
  });

  it("keeps the two questions separate even while their members agree", () => {
    // Same members today, different questions - the shop's available balance, and the recipient
    // number's rail cap. A tidy-up that merged them would add `paid` to the balance read and
    // subtract the same money twice, which is what withdrawal-caps.ts says in words.
    expect([...COUNTED_TOWARD_CAPS]).toEqual([...OPEN_CAP_STATUSES]);
    expect(COUNTED_TOWARD_CAPS).not.toBe(OPEN_CAP_STATUSES);
  });
});
