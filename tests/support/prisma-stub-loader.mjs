// The resolve hook that puts prisma-client-stub.mjs in place of `@prisma/client`.
//
// Invocation, from the repository root:
//
//   NODE_OPTIONS="--experimental-loader=$PWD/tests/support/prisma-stub-loader.mjs --no-warnings" \
//     npx jest -c jest.unit.config.js tests/unit/<file>.spec.ts
//
// NODE_OPTIONS rather than a jest setting: these specs run scripts with `spawnSync(process.execPath,
// ...)`, and a child inherits the environment but not the parent's jest config. A
// `moduleNameMapper` would fix the spec's own import and leave the child dying at its import, which
// is the failure the stub exists to get past.
//
// What this does not map: subpaths such as `@prisma/client/runtime/...`. They keep resolving to the
// real package, so a module that imports one fails as it did before - deliberately, because a stub
// that answered a runtime import would be pretending to be a client it is not.
export async function resolve(specifier, context, next) {
  if (specifier === "@prisma/client") {
    return { url: new URL("./prisma-client-stub.mjs", import.meta.url).href, shortCircuit: true };
  }
  return next(specifier, context);
}
