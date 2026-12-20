"use client";
// The deploy's cash switch, read once and shared (row 325).
//
// The flag is global: it says what this deployment takes, not what one page does. It used to be a
// prop, which meant every page that renders the footer had to read it in a server component and
// hand it down - and the pages that forgot kept rendering a footer advertising a payment method
// the server would refuse. The root layout is a server component and reads it once; the footer and
// the payment-method panel read it from here.
//
// The default is `false`, and that is the safe direction: a client tree mounted without a provider
// (a test, a storybook, a future route rendered outside the layout) advertises the methods every
// deployment takes rather than a method it may not. A missing provider must not be able to promise
// cash on delivery.
import React, { createContext, useContext } from "react";

const CashEnabledContext = createContext<boolean>(false);

export const CashFlagProvider = ({
  value,
  children,
}: {
  value: boolean;
  children: React.ReactNode;
}) => <CashEnabledContext.Provider value={value}>{children}</CashEnabledContext.Provider>;

export const useCashEnabled = () => useContext(CashEnabledContext);
