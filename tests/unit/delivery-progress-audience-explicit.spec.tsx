/** @jest-environment jsdom */
// Row 1438: the seller's order page got the shared delivery card's seller sentence
// by default.
//
// `DeliveryProgress` takes an `audience`, and its default is "seller" - which reads
// as the right answer on the seller's page and as the wrong one on the admin's,
// where the sentence tells the reader to check the admin panel they are already in.
// The admin's call site has always said which it is; the seller's relied on the
// default, so nothing at that call site recorded which sentence the page asks for
// and a change to the default would have moved it silently.
//
// These cases pin both call sites and both sentences. The pin that exists on master
// covers the admin one only.
import fs from "fs";
import path from "path";
import { render, cleanup } from "@testing-library/react";
import DeliveryProgress from "packages/ui/components/delivery-progress";

afterEach(cleanup);

const source = (relative: string) =>
  fs.readFileSync(path.join(process.cwd(), relative), "utf8");

const unrecognised = { kind: "unrecognised" } as never;

describe("the audience the shared delivery card is asked for", () => {
  it("is named at the seller's call site rather than left to the default", () => {
    expect(source("apps/seller-ui/src/app/(routes)/order/[id]/page.tsx")).toContain(
      '<DeliveryProgress progress={deliveryProgress} audience="seller" />',
    );
  });

  it("is named at the admin's call site too", () => {
    expect(source("apps/admin-ui/src/app/order/[id]/page.tsx")).toContain('audience="admin"');
  });

  it("decides one sentence, and it is the one each reader can act on", () => {
    const seller = render(<DeliveryProgress progress={unrecognised} audience="seller" />);
    expect(seller.getByTestId("delivery-unrecognised").textContent).toContain(
      "Check the order in the admin panel",
    );
    seller.unmount();

    const admin = render(<DeliveryProgress progress={unrecognised} audience="admin" />);
    expect(admin.getByTestId("delivery-unrecognised").textContent).toContain(
      "Nothing here can tell you how far it has got.",
    );
    expect(admin.getByTestId("delivery-unrecognised").textContent).not.toContain("admin panel");
  });
});
