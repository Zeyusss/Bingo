// One composer for the hold, in the refusal and on the screen.
//
// The sentence a seller reads when their payout destination is still inside its hold exists in two
// places that must never disagree: the 409 the request route answers, and the line under the picker on
// the withdrawals page. Written twice, a copy edit to one leaves the other telling the seller a
// different rule about their own money - the shape the refund rows kept filing.
//
// So this pins the composer and not the wording: the refusal's message IS `coolingSentence` for the
// same date, and the page imports that function rather than spelling a sentence of its own.
import fs from "fs";
import path from "path";

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { decideWithdrawalRequest } from "../../apps/order-service/src/controllers/order/withdrawals";
import { coolingSentence } from "@packages/utils/seller-payout-destinations";

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2026-12-20T12:00:00Z");

const decision = (payableAfter: Date | null) =>
  decideWithdrawalRequest({
    now: NOW,
    shopId: "shop_1",
    sellerId: "seller_1",
    idempotencyKey: "wd-key-0001",
    currency: "EGP",
    amountMinor: 10_000,
    destination: {
      id: "pm_1",
      type: "vodafone",
      masked: "•••• 5678",
      identifierHash: "hash_5678",
      payableAfter,
      archivedAt: null,
    },
    existingForKey: null,
    availableMinor: 500_000,
    pendingRequestMinor: 0,
    sentTodayMinor: 0,
    sentThisMonthMinor: 0,
    heldMinor: 0,
    refundReservedMinor: 0,
    withdrawalMinimumMinor: 0,
    withdrawalMinimumConfigured: true,
    withdrawalsOpen: true,
  } as any);

it("refuses with the composer's own sentence, rule and instant together", () => {
  const payableAfter = new Date(NOW.getTime() + 6 * HOUR);

  const refused = decision(payableAfter);

  expect(refused).toMatchObject({ ok: false, status: 409 });
  // Not "contains": the whole message, so a second sentence bolted on in the route reds this.
  expect((refused as any).message).toBe(coolingSentence({ payableAfter, now: NOW }));
  expect((refused as any).message).toContain("It opens on");
});

it("does not refuse once the hold has passed", () => {
  // The control: the same request with an open destination is accepted, so the case above measures the
  // hold and not the fixture.
  expect(decision(new Date(NOW.getTime() - HOUR))).toMatchObject({ ok: true, status: 201 });
});

it("has the seller's page print that same function rather than a sentence of its own", () => {
  const page = fs.readFileSync(
    path.join(__dirname, "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page.tsx"),
    "utf8",
  );
  expect(page).toContain("coolingSentence");
  // A hand-written copy of the rule would read like one of these; the composer's sentence is the only
  // place the words exist.
  // Both halves: the wording the composer used to carry, and the wording it carries now, so a page
  // that grows its own copy fails here whichever sentence it copies.
  expect(page).not.toContain("cannot be paid on the same day it is added");
  expect(page).not.toContain("cannot be paid out yet");
  expect(page).not.toContain("It opens on ");
});
