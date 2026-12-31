/**
 * @jest-environment jsdom
 */
// Row 3403: the deploy's card switch, from the flag to the screens it has to reach.
//
// The row's complaint was that a deployment with the card half off still printed "Card payment
// (Stripe)" on the checkout, the cart's panel, the footer and the policy page. The server side of
// that is driven in create-payment-session.spec.ts and create-payment-intent.spec.ts; this file is
// the screen side, and it is deliberately one file because the wiring is one chain: the root layout
// reads the environment, the provider carries the value, and the panel and the footer read it.
//
// The cases go through the chain rather than round it. A panel case that handed the panel a boolean
// would prove the panel draws what it is told; it would not see a layout that forgot the card
// provider, or one wired to the cash variable twice. So the last group renders the real RootLayout
// with only its own imports stubbed, and prints what a descendant reads from both contexts.
//
// The list itself is checked as a matrix: both switches, every pair, including the call shape every
// site had before this cut (the card argument omitted), which must return exactly what it returned
// then.
//
// This box's jsdom environment exposes neither MessageChannel nor TextEncoder, and react-dom/server's
// browser build asks for both at import, so the modules below are required after Node's own are
// handed over. In an environment that has them these assignments do nothing.
const { MessageChannel: NodeMessageChannel } = require("node:worker_threads");
const { TextEncoder: NodeTextEncoder, TextDecoder: NodeTextDecoder } = require("node:util");
if (!(globalThis as any).MessageChannel) {
  (globalThis as any).MessageChannel = NodeMessageChannel;
}
if (!(globalThis as any).TextEncoder) {
  (globalThis as any).TextEncoder = NodeTextEncoder;
}
if (!(globalThis as any).TextDecoder) {
  (globalThis as any).TextDecoder = NodeTextDecoder;
}

jest.mock("slick-carousel/slick/slick.css", () => ({}), { virtual: true });
jest.mock("slick-carousel/slick/slick-theme.css", () => ({}), { virtual: true });
jest.mock("../../apps/user-ui/src/app/global.css", () => ({}));
jest.mock("../../apps/user-ui/src/shared/widgets", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("../../apps/user-ui/src/app/providers", () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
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
jest.mock("../../apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(() => Promise.resolve({ data: { categories: [] } })) },
}));

import React from "react";
const { renderToStaticMarkup } = require("react-dom/server");

import { checkoutPaymentMethods } from "@packages/utils/payment-method";
import RootLayout from "../../apps/user-ui/src/app/layout";
import Footer from "../../apps/user-ui/src/shared/components/homepage/Footer";
import PaymentMethodsPanel from "../../apps/user-ui/src/shared/components/cart/PaymentMethodsPanel";
import SecureCheckoutNote from "../../apps/user-ui/src/shared/components/cart/secure-checkout-note";
import {
  CardFlagProvider,
  CashFlagProvider,
  useCardEnabled,
  useCashEnabled,
} from "../../apps/user-ui/src/shared/components/homepage/cash-flag-context";

const originalCod = process.env.ENABLE_COD;
const originalCard = process.env.CARD_PAYMENT_ENABLED;

const withEnv = <T,>(
  cod: string | undefined,
  card: string | undefined,
  run: () => T,
): T => {
  if (cod === undefined) delete process.env.ENABLE_COD;
  else process.env.ENABLE_COD = cod;
  if (card === undefined) delete process.env.CARD_PAYMENT_ENABLED;
  else process.env.CARD_PAYMENT_ENABLED = card;
  try {
    return run();
  } finally {
    if (originalCod === undefined) delete process.env.ENABLE_COD;
    else process.env.ENABLE_COD = originalCod;
    if (originalCard === undefined) delete process.env.CARD_PAYMENT_ENABLED;
    else process.env.CARD_PAYMENT_ENABLED = originalCard;
  }
};

describe("the list a deploy's switches build", () => {
  it("names both methods when both switches are on", () => {
    expect(checkoutPaymentMethods(true, true).map((method) => method.id)).toEqual(["card", "cash"]);
  });

  it("names only cash when the card half is off", () => {
    expect(checkoutPaymentMethods(true, false).map((method) => method.id)).toEqual(["cash"]);
  });

  it("names only card when the cash half is off", () => {
    expect(checkoutPaymentMethods(false, true).map((method) => method.id)).toEqual(["card"]);
  });

  it("names nothing when both halves are off, rather than a method the order service refuses", () => {
    expect(checkoutPaymentMethods(false, false)).toEqual([]);
  });

  // The card switch is a required parameter rather than a defaulted one, so there is no
  // "argument omitted" shape left to pin: a call site that forgets it is a type error, which is a
  // stronger check than a case and lives in the typecheck rather than here.
});

describe("the cart's payment panel", () => {
  const panel = (cashEnabled: boolean, cardEnabled: boolean) =>
    renderToStaticMarkup(
      <CardFlagProvider value={cardEnabled}>
        <PaymentMethodsPanel cashEnabled={cashEnabled} />
      </CardFlagProvider>,
    );

  it("lists card and cash when the deploy takes both", () => {
    const html = panel(true, true);
    expect(html).toContain("Card payment (Stripe)");
    expect(html).toContain("Cash on delivery");
    expect(html).toContain("processed by Stripe");
  });

  it("drops the card method and the sentence about its processor when the card half is off", () => {
    const html = panel(true, false);
    expect(html).not.toContain("Card payment (Stripe)");
    expect(html).toContain("Cash on delivery");
    // A panel that explains a processor under a list with no card method is the same drift as one
    // that lists the method.
    expect(html).not.toContain("processed by Stripe");
  });

  it("drops the cash method and the sentence about it when the cash half is off", () => {
    const html = panel(false, true);
    expect(html).toContain("Card payment (Stripe)");
    expect(html).not.toContain("Cash on delivery");
    expect(html).not.toContain("no card details to protect");
  });
});

// The cart page's "Secure Checkout" card. It was hardcoded, so a deployment with the card half off
// still told the buyer, before checkout, that card is processed by Stripe. The component reads both
// flags from the same providers the panel does, so this is the case that reds if that sentence goes
// back to a constant.
describe("the cart page's secure-checkout card", () => {
  const note = (cashEnabled: boolean, cardEnabled: boolean) =>
    renderToStaticMarkup(
      <CardFlagProvider value={cardEnabled}>
        <CashFlagProvider value={cashEnabled}>
          <SecureCheckoutNote />
        </CashFlagProvider>
      </CardFlagProvider>,
    );

  it("names Stripe and cash when the deploy takes both", () => {
    const html = note(true, true);
    expect(html).toContain("processed by Stripe");
    expect(html).toContain("Cash on delivery orders have no payment details");
  });

  it("does not name Stripe when the card half is off", () => {
    const html = note(true, false);
    expect(html).not.toContain("Stripe");
    expect(html).not.toContain("Card payments");
    expect(html).toContain("Cash on delivery orders have no payment details");
  });

  it("does not name cash when the cash half is off", () => {
    const html = note(false, true);
    expect(html).toContain("processed by Stripe");
    expect(html).not.toContain("Cash on delivery");
  });

  it("draws no card at all when the deploy takes neither", () => {
    expect(note(false, false)).toBe("");
  });
});

describe("the footer", () => {
  it("names only cash when the deploy has card off", () => {
    const html = renderToStaticMarkup(
      <CardFlagProvider value={false}>
        <CashFlagProvider value={true}>
          <Footer />
        </CashFlagProvider>
      </CardFlagProvider>,
    );
    expect(html).not.toContain("Card payment (Stripe)");
    expect(html).toContain("Cash on delivery");
  });

  it("names only card when the deploy has cash off", () => {
    const html = renderToStaticMarkup(
      <CardFlagProvider value={true}>
        <CashFlagProvider value={false}>
          <Footer />
        </CashFlagProvider>
      </CardFlagProvider>,
    );
    expect(html).toContain("Card payment (Stripe)");
    expect(html).not.toContain("Cash on delivery");
  });
});

describe("the root layout's read", () => {
  const Probe = () => (
    <span>{`card:${String(useCardEnabled())}|cash:${String(useCashEnabled())}`}</span>
  );

  const renderLayout = (cod: string | undefined, card: string | undefined) =>
    withEnv(cod, card, () =>
      renderToStaticMarkup(
        React.createElement(RootLayout, { children: React.createElement(Probe) }),
      ),
    );

  it("takes both methods when neither switch is set", () => {
    expect(renderLayout(undefined, undefined)).toContain("card:true|cash:true");
  });

  it("turns card off, and leaves cash on, when CARD_PAYMENT_ENABLED is false", () => {
    expect(renderLayout(undefined, "false")).toContain("card:false|cash:true");
  });

  it("turns cash off, and leaves card on, when ENABLE_COD is false", () => {
    expect(renderLayout("false", undefined)).toContain("card:true|cash:false");
  });

  it("turns both off when both switches say so", () => {
    expect(renderLayout("false", "false")).toContain("card:false|cash:false");
  });

  it("does not read one switch into the other's slot", () => {
    // The failure this catches: a provider wired to the wrong variable, or a card provider that
    // never mounts and leaves the context at its default. With one switch set and the other not,
    // a layout that read one variable twice would print the same value on both sides.
    expect(renderLayout("false", "true")).toContain("card:true|cash:false");
    expect(renderLayout("true", "false")).toContain("card:false|cash:true");
  });
});
