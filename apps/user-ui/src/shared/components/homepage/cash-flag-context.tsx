"use client";
// The deploy's payment switches, read once and shared (cash: row 325, card: row 3403).
//
// The flags are global: they say what this deployment takes, not what one page does. They used to
// be props, which meant every page that renders the footer had to read them in a server component
// and hand them down - and the pages that forgot kept rendering a footer advertising a payment
// method the server would refuse. The root layout is a server component and reads them once; the
// footer, the cart's payment panel and the buyer policy read them from here.
//
// The defaults point the safe way for each switch, and the safe way is not the same way.
//
// Cash defaults to `false`: a client tree mounted without a provider (a test, a storybook, a future
// route rendered outside the layout) advertises the methods every deployment takes rather than a
// method it may not, and a missing provider must not be able to promise cash on delivery.
//
// Card defaults to `true`, because card is what every deployment takes unless it says otherwise:
// a tree mounted without a provider lists the method that is on everywhere. A deployment that did
// turn card off is not promised anything silently - the order service refuses the placement and the
// checkout says so - and defaulting card to false here would hide a method that works on every real
// deployment from every screen rendered outside the layout.
import React, { createContext, useContext } from "react";

const CashEnabledContext = createContext<boolean>(false);
const CardEnabledContext = createContext<boolean>(true);

export const CashFlagProvider = ({
  value,
  children,
}: {
  value: boolean;
  children: React.ReactNode;
}) => <CashEnabledContext.Provider value={value}>{children}</CashEnabledContext.Provider>;

export const useCashEnabled = () => useContext(CashEnabledContext);

export const CardFlagProvider = ({
  value,
  children,
}: {
  value: boolean;
  children: React.ReactNode;
}) => <CardEnabledContext.Provider value={value}>{children}</CardEnabledContext.Provider>;

export const useCardEnabled = () => useContext(CardEnabledContext);
