// Every word the badge can be handed has a colour, and a word nobody decided about says so.
//
// Both recent-orders widgets chose a chip colour with a `switch` over five words and
// `default: return "default"`. While the badge printed the status column that was nearly right -
// the column's vocabulary is `ORDER_STATUSES`, five words. The badge prints the fold now, and the
// fold's vocabulary is the refund reader's and the delivery steps' too, so `pending_payment`,
// `abandoned`, `Delivered`, `Refund issued`, `Refund by hand`, `Payment disputed` and
// `Refund failed` all fell through to the same grey as a word nobody had thought about.
//
// The cases below take the vocabulary from the modules that own it rather than listing it here, so
// a word added upstream fails this spec until somebody decides its colour - which is the guard the
// switch could not have.
import {
  badgeVocabulary,
  statusVariantOf,
} from "@packages/utils/order-status-variant";
// The vocabulary the chip actually prints: `statusLabel` is set from `orderHeadline.label`, and
// that label is a value of this map. The first cut of this spec walked only the vocabularies the
// map itself imported, which is a guard that agrees with itself - it passed while five of the ten
// headline words fell to the undecided chip.
import { ORDER_HEADLINE_LABEL } from "@packages/utils/order-state";
import { ORDER_STATUSES } from "@packages/utils/order-status";
import { DELIVERY_STEPS } from "@packages/utils/delivery-status";
import { REFUND_STATES, refundLabelFor } from "@packages/utils/refund-copy";
import { partialRefundLabel } from "@packages/utils/refund-status";

it("names every word the chip actually prints, which is the headline's vocabulary", () => {
  // The map the badge's word comes from. Every member, so a headline added upstream fails here
  // until somebody decides its colour.
  for (const word of Object.values(ORDER_HEADLINE_LABEL)) {
    expect([word, statusVariantOf(word)]).not.toEqual([word, "unknown"]);
  }
  // The five the first cut left undecided, named here so the refusal is readable as its evidence:
  // before this cut each of these drew the dashed unknown chip on the two dashboards.
  expect(statusVariantOf("Waiting for payment")).toBe("warning");
  expect(statusVariantOf("Order placed")).toBe("info");
  expect(statusVariantOf("Problem reported")).toBe("warning");
  expect(statusVariantOf("Refunded")).toBe("info");
  expect(statusVariantOf("Closed without payment")).toBe("error");
  // And the rest of the map, so the whole set is pinned rather than the five.
  expect(statusVariantOf("Packed")).toBe("info");
  expect(statusVariantOf("Shipped")).toBe("info");
  expect(statusVariantOf("Out for delivery")).toBe("info");
  expect(statusVariantOf("Delivered")).toBe("info");
  expect(statusVariantOf("Cancelled")).toBe("error");
});

it("names every order status the column can hold", () => {
  for (const word of ORDER_STATUSES) {
    // The literal check, not "not undefined": `unknown` is an answer, and it is the one this
    // fails on - a named status coloured as un-named is the defect.
    expect([word, statusVariantOf(word)]).not.toEqual([word, "unknown"]);
  }
  expect(statusVariantOf("Paid")).toBe("success");
  expect(statusVariantOf("Pending")).toBe("warning");
  expect(statusVariantOf("pending_payment")).toBe("warning");
  expect(statusVariantOf("Cancelled")).toBe("error");
  expect(statusVariantOf("abandoned")).toBe("error");
});

it("names every delivery step, because the fold answers with a step on a row it cannot fold", () => {
  for (const step of DELIVERY_STEPS) {
    expect([step, statusVariantOf(step)]).not.toEqual([step, "unknown"]);
  }
  expect(statusVariantOf("Delivered")).toBe("info");
});

it("names every word the refund reader can print", () => {
  for (const state of REFUND_STATES) {
    const label = refundLabelFor(state);
    expect([label, statusVariantOf(label)]).not.toEqual([label, "unknown"]);
  }
  // A partial refund is its own word and not a state of `refundLabelFor`.
  expect([partialRefundLabel, statusVariantOf(partialRefundLabel)]).not.toEqual([
    partialRefundLabel,
    "unknown",
  ]);
  // The two the operator most needs to tell apart do not share a colour with "Paid".
  expect(statusVariantOf("Refund issued")).toBe("info");
  expect(statusVariantOf("Refund failed")).toBe("error");
  expect(statusVariantOf("Payment disputed")).toBe("error");
});

it("answers an un-named word with unknown, and never with the neutral chip", () => {
  // The mutation that decides the shape: return "default" here and this case fails, because the
  // screen would then draw a word nobody decided about exactly like a word that is neutral.
  expect(statusVariantOf("Awaiting stock")).toBe("unknown");
  expect(statusVariantOf("")).toBe("unknown");
  expect(statusVariantOf(null)).toBe("unknown");
  expect(statusVariantOf(undefined)).toBe("unknown");
  // And `Unknown`, which the chip itself prints when the fold could not answer, is that same gap.
  expect(statusVariantOf("Unknown")).toBe("unknown");
});

it("reads the word the same way whatever case and spacing it arrives in", () => {
  expect(statusVariantOf("paid")).toBe("success");
  expect(statusVariantOf("  PAID  ")).toBe("success");
  expect(statusVariantOf("Refund Issued")).toBe("info");
});

it("the vocabulary it advertises is the vocabulary the modules own", () => {
  const words = badgeVocabulary();
  expect(words).toEqual(
    expect.arrayContaining([...ORDER_STATUSES, ...DELIVERY_STEPS, partialRefundLabel]),
  );
  for (const word of words) {
    expect([word, statusVariantOf(word)]).not.toEqual([word, "unknown"]);
  }
});
