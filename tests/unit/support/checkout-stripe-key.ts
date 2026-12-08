// The checkout page reads its publishable key once, when the module loads, and
// mounts the card form - and the retry that belongs to it - only when there is
// one. Nothing in the unit environment sets that key: jest.unit.config.js has no
// setup file, and the browser-check workflow that used to set it now runs without
// one on purpose, so it can exercise the card-unavailable state.
//
// A spec that drives the card form has to say the key exists before the page
// module is evaluated. Import this above the page, not after it: module imports
// run in the order they appear, and the page reads the key at the top of its own
// module.
process.env.NEXT_PUBLIC_STRIPE_PUBLIC_KEY = "pk_test_unit";

export {};
