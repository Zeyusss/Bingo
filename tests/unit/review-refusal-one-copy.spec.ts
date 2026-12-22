// One copy of the sentence a buyer with no delivered order is refused with.
//
// The page showed nothing in that state until it was given the server's own words, and the server had
// the sentence twice - once for a new review and once for a change - as a literal in each arm. Two
// copies of a sentence a buyer reads on one screen and is refused with on the next is the shape where
// the page promises something the refusal contradicts, so the sentence lives in the module that already
// holds the review window's other sentences and both sides read it.
//
// A source case for the two refusal sites, because the sentence is not reachable through a render: the
// arms that hold it need a database and a session. What it can show is that the literal is gone from
// them and the constant is there, and that the page imports the same constant rather than keeping one.
import fs from "fs";
import path from "path";
import { reviewNeedsADeliveredOrder } from "@packages/utils/review-window";

const ROOT = path.resolve(__dirname, "../..");
const SERVER = "apps/product-service/src/controllers/product/reviews.ts";
const PAGE = "apps/user-ui/src/shared/modules/product/ProductReviews.tsx";
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");

it("holds the sentence once, in the module the other review sentences live in", () => {
  expect(reviewNeedsADeliveredOrder).toBe("You can review a product once its order has been delivered.");
});

it("is the constant both refusal sites in product-service use, not a literal", () => {
  const server = read(SERVER);
  // Both arms: a new review, and a change to one.
  expect((server.match(/reviewNeedsADeliveredOrder/g) ?? []).length).toBe(3); // the import and the two arms
  expect(server).not.toContain('"You can review a product once its order has been delivered."');
});

it("is the constant the page shows where the control would be", () => {
  const page = read(PAGE);
  expect(page).toContain("reviewNeedsADeliveredOrder");
  expect(page).not.toContain('"You can review a product once its order has been delivered."');
});
