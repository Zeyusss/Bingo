// The Stripe API version this codebase is written against, pinned on purpose.
//
// The SDK sends the version it was built for when apiVersion is omitted, so a
// dependency bump silently migrates the API under every call site at once - a
// major version change nobody reviewed. Pinning makes that a one-line change
// with a diff and a test run attached to it.
//
// This value matches stripe 23.2.0 (Stripe.API_VERSION). Bump it deliberately,
// reading the changelog, never as a side effect of a dependency bump.
export const STRIPE_API_VERSION = "2026-11-18.endive" as const;
