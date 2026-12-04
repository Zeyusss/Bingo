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
    "apps/order-service/src/jobs/order-lifecycle.job.ts",
  ];
  const optional = ["deliveryDisputedAt", "paymentIntentId", "recoveryEmailSentAt", "checkoutExpiresAt", "refundStatus"];

  it("never filter with a bare null", () => {
    const offenders: string[] = [];
    for (const file of files) {
      read(file).split("\n").forEach((line, i) => {
        for (const field of optional) {
          // `where`-style filter: "field: null" inside an object that is not a data write
          if (new RegExp(`\\b${field}: null\\b`).test(line) && /where|status:|\{ id:|AND/.test(line) && !/data:|unset\(/.test(line)) {
            offenders.push(`${file}:${i + 1}: ${line.trim()}`);
          }
        }
      });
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
