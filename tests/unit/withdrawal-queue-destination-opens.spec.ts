// The queue row carries the destination's date.
//
// An operator looking at a queue that is not moving needs to see that the request is not stuck: the
// destination it names is still inside its hold, and the row says when it opens. Without the field the
// only way to answer the seller is to open the destination screen in another tab.
import { attachDestinationFacts } from "../../apps/order-service/src/utils/withdrawal-queue-figures";

const HOUR = 60 * 60 * 1000;

it("carries when the destination opens, and takes the destination id off the row", () => {
  const opens = new Date(Date.now() + 6 * HOUR);
  const rows = attachDestinationFacts(
    [{ id: "wd-1", methodId: "m-1", amountMinor: 1000 }],
    [{ id: "m-1", createdAt: new Date(), holderName: "Zeyad Mohamed", verifiedStatus: "unverified", payableAfter: opens }],
  );

  expect(rows[0].destinationOpensAt).toEqual(opens);
  expect(rows[0]).not.toHaveProperty("methodId");
});

it("says null rather than inventing a date for a destination with no hold", () => {
  // A row written before the hold existed carries no date. Null is not "open now" - the screen says
  // nothing, and the request route answers the question with the composer the seller reads.
  const rows = attachDestinationFacts(
    [{ id: "wd-1", methodId: "m-1" }],
    [{ id: "m-1", createdAt: new Date(), holderName: "Zeyad Mohamed", verifiedStatus: "unverified" }],
  );

  expect(rows[0].destinationOpensAt).toBeNull();
});

it("says null for a destination whose row is gone", () => {
  const rows = attachDestinationFacts([{ id: "wd-1", methodId: "m-gone" }], []);
  expect(rows[0].destinationOpensAt).toBeNull();
});
