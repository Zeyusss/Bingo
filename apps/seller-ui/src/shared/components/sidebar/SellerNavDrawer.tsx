"use client";
// The seller's navigation on a phone.
//
// The drawer itself lives in packages/ui/components/nav-drawer.tsx, because the admin dashboard needed the
// same one and a second copy would drift from the measurements that set its breakpoint (at 560 the
// content column was 280 - the sidebar's own width - so the boundary is 768). This file keeps the
// seller's name for it and its own two identifiers, so nothing at the call site moved.
import React from "react";
import { NavDrawer } from "@packages/ui/components/nav-drawer";

export type SellerNavDrawerProps = {
  children: React.ReactNode;
  /** Read by a screen reader when the drawer opens. */
  label?: string;
};

export const SellerNavDrawer = ({ children, label = "Seller navigation" }: SellerNavDrawerProps) => (
  <NavDrawer id="seller-nav" label={label}>
    {children}
  </NavDrawer>
);

export default SellerNavDrawer;
