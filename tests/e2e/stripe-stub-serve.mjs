// Runs the Stripe stand-in as its own process.
//
// The integration checks start it inside the script that drives them (see
// flows.mjs), which works when the driver and the services share a process tree.
// The browser checks cannot: the browser is the driver, and the services call
// the provider on their own. So the UI workflow starts this file and points the
// services at it with STRIPE_API_HOST/PORT/PROTOCOL, which
// packages/libs/stripe/client.ts already reads and refuses outside development
// or test.
//
// What it is not: a Stripe emulator. It answers the calls our code makes and
// nothing else, so the run proves the request we build and what we do with the
// answer - not that Stripe would accept either.
import { startStripeStub } from "./stripe-stub.mjs";

const port = Number(process.env.STRIPE_STUB_PORT ?? 12111);
await startStripeStub(port);
console.log(`stripe stub listening on 127.0.0.1:${port}`);
