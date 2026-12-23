// The provider-refused stamp is an attempt record, and it outlives the refund.
//
// Measured, not imagined: a `settle-pending-refund` pass over a stamped row writes
// `{ refundStatus: "refunded", refundedMinor: 50000, refundOwedMinor: null, refundSettledMinor: { increment: 50000 } }`
// and no `refundProviderRefusedAt` key at all, so a refused row that was paid back by hand ends
// `refunded` and still stamped. The stamp is history; a reader that names the column gets history.
//
// `providerRefusedRefund` is the one place that pairs it with the status a refusal leaves behind,
// and these cases pin both halves of that: it reads as refused while the refund is still `manual`,
// and it does not once the money has been dealt with. The source pins at the end are what keep a
// later reader from taking the raw column again - that is the defect this file exists to prevent,
// not the sentence it was first noticed in.
import fs from "fs";
import path from "path";
import { providerRefusedRefund } from "@packages/utils/refund-refusal";

const REFUSED_AT = new Date("2026-12-01T10:00:00Z");

// The row a refusal leaves: the stamp and `manual` written in one statement.
const refused = { refundStatus: "manual", refundedMinor: 50000, refundOwedMinor: 50000, refundProviderRefusedAt: REFUSED_AT };

// The row the settle leaves, from the write captured off `settlePendingRefund`: the money has gone
// back and the stamp is untouched.
const settledAfterRefusal = {
  refundStatus: "refunded",
  refundedMinor: 50000,
  refundOwedMinor: null,
  refundSettledMinor: 50000,
  refundProviderRefusedAt: REFUSED_AT,
};

it("reads as refused while the refund is still the one the provider refused", () => {
  expect(providerRefusedRefund(refused)).toBe(true);
});

it("does not read as refused once the money has gone back", () => {
  // The whole point: this row was refused and then paid, and the stamp is still on it.
  expect(settledAfterRefusal.refundProviderRefusedAt).toEqual(REFUSED_AT);
  expect(providerRefusedRefund(settledAfterRefusal)).toBe(false);
});

it("does not read as refused on a row a hand payout is already queued for", () => {
  // The gate is the status a refusal leaves behind. `manual_pending` has its own sentence saying
  // the money is still owed, so the refusal line there would be a second answer to a question the
  // page has already answered - and widening the gate is a behaviour change, not a tidy-up.
  expect(providerRefusedRefund({ ...refused, refundStatus: "manual_pending" })).toBe(false);
});

it("reads as refused on no row that carries no stamp", () => {
  expect(providerRefusedRefund({ refundStatus: "manual" })).toBe(false);
  expect(providerRefusedRefund({ refundStatus: "manual", refundProviderRefusedAt: null })).toBe(false);
  expect(providerRefusedRefund(null)).toBe(false);
  expect(providerRefusedRefund(undefined)).toBe(false);
});

it("is the only way the tree asks the question, and the one exception says why", () => {
  // A walk, not a search I can describe. The first version of this pin read two files and could not
  // see a third reader, which is exactly how two more raw reads survived the first cut - the buyer's
  // detail payload and the admin list both computed `refundFailed` from the column. So this reads
  // every source file under apps/ and packages/ and decides, line by line, which hits are allowed.
  const root = path.join(__dirname, "../..");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".next" || entry.name === "dist") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(root, "apps"));
  walk(path.join(root, "packages"));

  const allowed = [
    // The helper itself, which is where the column is supposed to be read.
    /packages\/utils\/refund-refusal\.ts$/,
  ];
  // Hits that are not claims about the refund's state, each with the reason it is allowed.
  const allowedLines: Array<[RegExp, string]> = [
    [/refundProviderRefusedAt\?:\s/, "a type declaration: the field's shape"],
    [/refundProviderRefusedAt:\s*true/, "a Prisma select: it sends the column to a page, it does not read it"],
    [/refundProviderRefusedAt:\s*refundRefusedByProvider/, "the writer: the cancel door's own refusal arm"],
    [/refundProviderRefusedAt:\s*refusedAt/, "the writer: the cancel door's own refundRecord"],
    // Writes, not reads. Every write of the refund state now decides the stamp's fate in the same
    // write - clearing it when the manual obligation is not one a provider refused, setting it on
    // the arm where the provider refused this refund - and `check-refund-status-one-writer.js`'s
    // RS3 holds that. Naming the column here to write it is not the raw read this pin forbids.
    [/refundProviderRefusedAt:\s*null,/, "a writer clearing the stamp with the state it wrote (RS3)"],
    [
      /refundProviderRefusedAt:\s*new Date\(\),/,
      "the writer: the cancel door's own refusal arm, stamping at the clock of the request it answered (orders.ts:9570)",
    ],
    [
      /refundProviderRefusedAt:\s*new Date\(now\),/,
      "the refusal arm writing the stamp for the refund it refused (RS3), at the clock this pass was given - the argument is named rather than the pattern left open, so an arbitrary date cannot pass here",
    ],
    [
      /refundProviderRefusedAt:\s*refusalStamp,/,
      "the day-long hand-over carrying a stamp the row arrived with, rather than clearing it (RS3)",
    ],
    [
      /Boolean\(\s*$/,
      "the admin queue's send-money warning (orders.ts:7694): kept on the raw stamp on purpose",
    ],
  ];
  const offenders: string[] = [];
  for (const file of files) {
    if (allowed.some((re) => re.test(file))) continue;
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      if (!line.includes("refundProviderRefusedAt")) return;
      // Prose about the column is not a read of it. Every hit below is code.
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
      if (allowedLines.some(([re]) => re.test(line))) return;
      // The one raw read that is allowed keeps its decision beside it rather than in this list.
      if (
        line.trim() === "(order as { refundProviderRefusedAt?: unknown }).refundProviderRefusedAt," &&
        lines.slice(Math.max(0, index - 6), index).join("\n").includes("deliberately not through `providerRefusedRefund`")
      ) {
        return;
      }
      offenders.push(`${path.relative(root, file)}:${index + 1} ${line.trim()}`);
    });
  }
  expect(offenders).toEqual([]);
  // And the one exception is stated at the site, not only here.
  const orders = fs.readFileSync(
    path.join(root, "apps/order-service/src/controllers/order/orders.ts"),
    "utf8",
  );
  expect(orders).toContain("deliberately not through `providerRefusedRefund`");
  expect(orders).toContain("show the warning and cost a look, not to hide");
});
