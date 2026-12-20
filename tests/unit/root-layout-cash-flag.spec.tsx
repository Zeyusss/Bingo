/**
 * @jest-environment jsdom
 */
// Row 325, the last link: the root layout is where the switch is read.
//
// The rebuild moved the read off the pages and onto the layout, and the reviewer measured what
// that left unproved: replacing `cashOnDeliveryEnabled(process.env.ENABLE_COD)` with a literal
// `true` kept all 233 cases green, because nothing renders the layout - the route cases stub the
// client body and print the prop they were handed, so they prove the pages pass what they are
// given, not that the value ever came from the environment.
//
// So these cases render the layout itself. The children are a probe that prints the provider's
// value, which is exactly what the footer and the payment panel read. One case with the switch
// off and one with it unset: the second is the one that catches a literal `false`, and it is the
// ordinary state of a deploy that never set the variable.
//
// The layout is a server component and its imports are the app's own client tree, so each of
// those is stubbed here - the stylesheets because jest cannot parse them, the widgets because
// they pull in a store this case does not need. What is deliberately NOT stubbed is
// `CashFlagProvider` and `useCashEnabled`: the value the probe prints has to come through the
// provider the layout wraps its children in, or this proves nothing.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("../../apps/user-ui/src/app/global.css", () => ({}), { virtual: true });
jest.mock("slick-carousel/slick/slick.css", () => ({}));
jest.mock("slick-carousel/slick/slick-theme.css", () => ({}));
jest.mock("../../apps/user-ui/src/shared/widgets", () => ({
  __esModule: true,
  default: () => <header>header</header>,
}));
jest.mock("../../apps/user-ui/src/app/providers", () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock("../../apps/user-ui/src/shared/components/cart/SideCartWrapper", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("../../apps/user-ui/src/shared/components/auth/LoginPromptWrapper", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("../../apps/user-ui/src/shared/components/modals/PersonalizationModal", () => ({
  __esModule: true,
  default: () => null,
}));

import RootLayout from "../../apps/user-ui/src/app/layout";
import { useCashEnabled } from "../../apps/user-ui/src/shared/components/homepage/cash-flag-context";

// What the footer and the payment panel do: read the flag the layout provides.
const Probe = () => <span>{`cash:${String(useCashEnabled())}`}</span>;

const original = process.env.ENABLE_COD;

const renderLayout = (value: string | undefined) => {
  if (value === undefined) delete process.env.ENABLE_COD;
  else process.env.ENABLE_COD = value;
  try {
    return renderToStaticMarkup(
      (RootLayout as any)({ children: React.createElement(Probe) }) as React.ReactElement,
    );
  } finally {
    if (original === undefined) delete process.env.ENABLE_COD;
    else process.env.ENABLE_COD = original;
  }
};

describe("the root layout reads the deploy's cash switch", () => {
  it("hands the tree cash off when the switch says false", () => {
    // The value the order service refuses cash on. A layout that hard-coded `true`, or that
    // inverted the comparison, advertises a method checkout will reject.
    expect(renderLayout("false")).toContain("cash:false");
  });

  it("hands the tree cash on when the switch is unset", () => {
    // The ordinary deploy, and the case that catches a literal `false`: the switch is only off
    // when it says exactly "false" (packages/utils/payment-method.ts:51).
    expect(renderLayout(undefined)).toContain("cash:true");
  });

  it("hands the tree cash on for any other value the deploy might hold", () => {
    // A misspelled or empty value is not a refusal - the same comparison the order service makes.
    expect(renderLayout("")).toContain("cash:true");
    expect(renderLayout("true")).toContain("cash:true");
  });
});
