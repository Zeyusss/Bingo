// The resolve hook: one specifier, rewritten, everything else left alone.
//
// A resolve hook sees the specifier before Node resolves it, so this is the only place a bare
// `@prisma/client` can be turned into a local module without a `node_modules` entry and without
// changing the script under test. `next()` is what keeps this honest: every other specifier,
// including the relative `./lib/index-definition.js` the index scripts import beside it, resolves
// exactly as it would have.
const STUBBED = "@prisma/client";

export async function resolve(specifier, context, next) {
  if (specifier === STUBBED) {
    return { url: new URL("./prisma-client-stub.mjs", import.meta.url).href, shortCircuit: true };
  }
  return next(specifier, context);
}
