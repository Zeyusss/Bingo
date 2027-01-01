import React from "react";
import { ShippingZonesCard } from "./ShippingZonesCard";

// Delivery pricing lives on its own page because it is a table an admin comes to change, not a
// figure they glance at: the unpriced count is the first thing on it, and the four lists below are
// the four different things that can be wrong with it.
const ShippingPage = () => (
  <div className="p-6">
    <ShippingZonesCard />
  </div>
);

export default ShippingPage;
