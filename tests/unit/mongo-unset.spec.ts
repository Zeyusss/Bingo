import { readFileSync } from "fs";
import { join } from "path";
import { unset } from "../../packages/libs/mongo/unset";

const root = join(__dirname, "../..");
const read = (file: string) => readFileSync(join(root, file), "utf8");

it("unset() accepts both a null and an absent field", () => {
  expect(unset("deliveryDisputedAt")).toEqual({
    OR: [{ deliveryDisputedAt: null }, { deliveryDisputedAt: { isSet: false } }],
  });
});

// Prisma on Mongo does not match `field: null` against a field that was never
// written, and checkout writes orders without these. A bare null filter on them
// matches nothing, so a dispute, the COD receipt job, the intent stamp and the
// recovery emails all silently did nothing. Writes of null (data:) are fine.
describe("order filters on optional fields", () => {
  const files = [
    "apps/order-service/src/controllers/order/orders.ts",
    "apps/order-service/src/controllers/order/payment.ts",
    "apps/order-service/src/controllers/order/order-confirmation.ts",
    "apps/order-service/src/jobs/order-lifecycle.job.ts",
    "apps/order-service/src/jobs/order-notifications.job.ts",
    "apps/order-service/src/utils/order-notify-filters.ts",
    "apps/auth-service/src/utils/logout-sessions.ts",
    "apps/auth-service/src/utils/token-version-guard.ts",
  ];
  const optional = [
    "deliveryDisputedAt",
    "paymentIntentId",
    "recoveryEmailSentAt",
    "checkoutExpiresAt",
    "refundStatus",
    "notifiedAt",
    "notifyAbandonedAt",
    "notifyLeaseUntil",
    "notifyPendingAt",
    "paidIntentSeenAt",
    "tokenVersion",
  ];

  // Multi-line aware: a lone `paymentIntentId: null,` inside a where that spans
  // several lines is caught too. A line is a filter unless it sits in a data
  // write (data: { ... }) or is wrapped in unset().
  it("never filter with a bare null", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const src = read(file);
      for (const field of optional) {
        const re = new RegExp(`\\b${field}: null\\b`, "g");
        let m: RegExpExecArray | null;
        while ((m = re.exec(src))) {
          // walk back to the opening brace of the object this key is in, then
          // read the key in front of that object
          let depth = 0;
          let i = m.index - 1;
          while (i >= 0 && !(src[i] === "{" && depth === 0)) {
            if (src[i] === "}") depth++;
            else if (src[i] === "{") depth--;
            i--;
          }
          const before = src.slice(Math.max(0, i - 40), i);
          // A function that RETURNS the object a write uses is a write descriptor, not a filter:
          // `nothingOwedRecord()` is the record the cancel door writes when there is nothing left
          // to send, and its `refundStatus: null` is data. Read the text in front of the brace -
          // `=> (` or `return ` - rather than the nearest `data:`, because the descriptor is
          // defined away from the call that consumes it.
          if (/=>\s*\(?\s*$/.test(before) || /\breturn\s*$/.test(before)) continue;
          const line = src.slice(0, m.index).split("\n").length;
          const text = src.split("\n")[line - 1] ?? "";
          if (/^\s*(\/\/|\*)/.test(text)) continue;
          // inside a write: a data:/create: value, also behind a ternary
          const ctx = src.slice(Math.max(0, i - 700), i);
          const lastWrite = Math.max(ctx.lastIndexOf("data:"), ctx.lastIndexOf("create:"), ctx.lastIndexOf("set:"));
          if (lastWrite > ctx.lastIndexOf("where:")) continue;
          if (/unset\($/.test(before)) continue;
          // A null arm paired with an isSet:false arm for the same field in the
          // same OR is the tolerant form too, whether unset() wrote it or the
          // query needed a third arm of its own (a lease also has an expiry).
          // Read a window around the match rather than the enclosing braces: the
          // pair sits in an OR array, not in the arm's own object.
          const window = src.slice(Math.max(0, m.index - 300), m.index + 300);
          const tolerant = new RegExp(`\\b${field}:\\s*\\{\\s*isSet:\\s*false\\s*\\}`);
          if (tolerant.test(window)) continue;
          offenders.push(`${file}:${line}: ${field}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("chat, review-moderation and the lifecycle reminder claim use the tolerant form too", () => {
    const checks: [string, RegExp][] = [
      ["apps/chatting-service/src/controllers/chatting.ts", /deletedAt: null\b/],
      ["apps/admin-service/src/controllers/admin/reviews.ts", /resolvedAt: null\b/],
      ["apps/seller-service/src/controllers/seller/review-moderation.ts", /resolvedAt: null\b/],
      ["apps/order-service/src/jobs/order-lifecycle.job.ts", /where: \{[^}]*deliveryConfirmReminderSentAt: null\b/],
    ];
    const offenders = checks.filter(([file, re]) => re.test(read(file))).map(([file]) => file);
    expect(offenders).toEqual([]);
  });

  it("checkout writes the optional dispute and refund fields as null", () => {
    const src = read("apps/order-service/src/controllers/order/payment.ts");
    expect(src).toMatch(/deliveryDisputedAt: null,\s*\n\s*refundStatus: null,/);
  });
});
