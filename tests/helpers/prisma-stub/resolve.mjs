// Resolve `@prisma/client` - and only that package - to the stub beside this file.
//
// The narrowness is the point: a hook that rewrote every specifier would make the spawned script
// test the hook rather than the script. Everything else resolves exactly as it would without this
// file, so a case that drives the stub is still driving the real script's own imports.
const STUB = new URL("./client.mjs", import.meta.url).href;

export async function resolve(specifier, context, next) {
  if (specifier === "@prisma/client") return { url: STUB, shortCircuit: true };
  if (specifier.startsWith("@prisma/client/")) {
    // A subpath import is the same package; the stub answers for it rather than letting the real
    // client's runtime load behind a stubbed constructor.
    return { url: STUB, shortCircuit: true };
  }
  return next(specifier, context);
}
