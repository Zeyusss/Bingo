// Spawn an index script in a real process, optionally with `@prisma/client` resolved to a stub.
//
// The scripts are driven as processes because the property under test is the exit code an operator's
// shell reads. Without the stub, a spawn can only reach the read-failure arm: the run gets a
// DATABASE_URL that refuses immediately, so the script dies before any reply arrives and its refusal
// branch - the one that names the colliding rows - is never executed. The stub is reached through
// `node --import`, a resolve hook, because nothing beside the spawned process can change how a bare
// specifier resolves from scripts/.
import { spawnSync, type SpawnSyncReturns } from "child_process";
import { join } from "path";

const REGISTER = join(__dirname, "prisma-stub/register.mjs");
const SCRIPTS = join(__dirname, "../../scripts");

// A database that refuses on the first selection, for the cases that measure the read-failure arm.
export const REFUSED_DATABASE_URL =
  "mongodb://127.0.0.1:1/unreachable?directConnection=true&serverSelectionTimeoutMS=500";

// A database that is never opened: the stub answers every command, so this URL is only there to get
// past the script's own "no DATABASE_URL" guard.
const STUBBED_DATABASE_URL = "mongodb://127.0.0.1:1/stubbed-by-the-harness";

export type PrismaStubMode = "present" | "create" | "duplicate";

export const spawnIndexScript = (
  script: string,
  options: { mode?: PrismaStubMode; stub?: boolean; databaseUrl?: string } = {},
): SpawnSyncReturns<string> => {
  const { mode = "present", stub = true, databaseUrl } = options;
  const target = join(SCRIPTS, script);
  const args = stub ? ["--import", REGISTER, target] : [target];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: databaseUrl ?? (stub ? STUBBED_DATABASE_URL : REFUSED_DATABASE_URL),
  };
  if (stub) env.PRISMA_STUB_MODE = mode;
  else delete env.PRISMA_STUB_MODE;
  return spawnSync("node", args, { encoding: "utf8", timeout: 30000, env });
};
