/**
 * @jest-environment jsdom
 */
// The storefront header names the shop's currency and offers no choice (row 525).
//
// The header opened in EUR and offered EUR/USD/EGP in a dropdown that only
// changed its own label: nothing persisted the choice, nothing sent it to the
// server, and no price read it, while every price in the app is formatted in
// EGP. The selector is gone and the header renders the same CURRENCY constant
// the prices use. This renders the real header bar and asserts the first paint:
// it says EGP, the other two currencies are absent, and nothing in it is a
// control that could bring the choice back.
import React from "react";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";

jest.mock("next/image", () => ({
  __esModule: true,
  default: ({ src, alt, quality, priority, ...rest }: any) => (
    <img src={typeof src === "string" ? src : "img"} alt={alt} {...rest} />
  ),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock("apps/user-ui/src/assets/images/flags/eg.svg", () => ({
  __esModule: true,
  default: "eg.svg",
}));
// The other two flags are mocked too, so this spec can also be pointed at the
// header as it was before the selector was removed: without them the old
// component fails to load on an unparseable svg and the run measures nothing.
jest.mock("apps/user-ui/src/assets/images/flags/eu.svg", () => ({
  __esModule: true,
  default: "eu.svg",
}));
jest.mock("apps/user-ui/src/assets/images/flags/us.svg", () => ({
  __esModule: true,
  default: "us.svg",
}));
jest.mock("apps/user-ui/src/assets/images/experts/contact-expert.png", () => ({
  __esModule: true,
  default: "contact-expert.png",
}));

import TopBar from "../../apps/user-ui/src/shared/components/homepage/TopBar";
import { CURRENCY } from "@packages/utils/currency";

afterEach(cleanup);

describe("storefront header currency", () => {
  it("says EGP on the first paint, the same currency every price is in", () => {
    render(<TopBar />);

    // The constant is what the prices read; EGP is the shop's currency, so a
    // change to either one shows up here rather than on a customer's total.
    expect(CURRENCY).toBe("EGP");
    expect(screen.getByText("EGP")).toBeTruthy();
  });

  it("offers no other currency", () => {
    render(<TopBar />);

    expect(screen.queryByText("EUR")).toBeNull();
    expect(screen.queryByText("USD")).toBeNull();
  });

  it("has nothing to click that could bring the choice back", () => {
    render(<TopBar />);

    const label = screen.getByText("EGP");
    // The old control was a div with cursor-pointer that opened a menu on click. Asked as the two
    // things that would make it a control - a button, or something that says it is one - rather
    // than as the styling token it used to carry, which a rename would satisfy while leaving the
    // click target on the page.
    expect(label.closest("button")).toBeNull();
    expect(label.closest("[role='button'], a")).toBeNull();

    fireEvent.click(label);

    // Nothing opened: a menu would have offered the other two currencies.
    expect(screen.queryByText("USD")).toBeNull();
    expect(screen.queryByText("EUR")).toBeNull();
  });
});
