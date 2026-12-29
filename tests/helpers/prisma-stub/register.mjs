// The entry point a spawned process loads with `node --import`.
//
// A spec that spawns an index script runs it in a real process, which is the only way to observe the
// exit code an operator's shell reads. That process imports `@prisma/client` by bare specifier, and
// nothing a spec puts beside the spawned process can change how that resolves: resolution starts at
// the importing file (scripts/, whose node_modules the repo already has), and NODE_PATH does not
// apply to ESM. So the only lever that reaches the import is a resolve hook, registered before the
// script is loaded.
//
// `node --import ./tests/helpers/prisma-stub/register.mjs scripts/<index>.mjs` is the whole of it.
import { register } from "node:module";

register("./resolve.mjs", import.meta.url);
