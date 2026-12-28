// Registers the hook that lets a spec spawn a script whose `@prisma/client` is a stub.
//
// The index scripts import the client by bare specifier and talk to it with `$runCommandRaw`, so
// the arms that matter - a duplicate refusing the index build, a collection that has no index at
// all - are only reachable against a database that answers the way those arms expect. One spec
// already spawns eight scripts that import the client against a refusing `DATABASE_URL`
// (`deploy-precheck-exit-codes.spec.ts`), so every run of those reaches the connection error and
// none reaches a conflict arm. Thirty-eight files under `scripts/` import the client.
//
// A temp `node_modules` beside the spawned process does nothing - resolution starts at the
// importing file, which is under `scripts/` - and `NODE_PATH` does not apply to ESM. What does
// apply is a resolve hook, registered before the entry module loads, which is why the spawn looks
// like `node --import tests/unit/stubs/prisma-register.mjs scripts/<script>.mjs`.
//
// The hook rewrites one specifier and nothing else; see prisma-hooks.mjs for that and
// prisma-client-stub.mjs for what the replaced module does.
import { register } from "node:module";

register("./prisma-hooks.mjs", import.meta.url);
