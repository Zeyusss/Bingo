#!/usr/bin/env node
// Runs after `npm ci`. It generates the Prisma client, which every service's
// type-check needs: without it @prisma/client's permissive types stand in and a
// wrong field or a renamed column type-checks clean.
//
// Two things it must never do is break an install:
//
//   1. Dockerfile.service copies package.json and package-lock.json, runs
//      `npm ci`, and only then copies the source. At that point there is no
//      prisma/schema.prisma, so `prisma generate` exits 1 with "file not found"
//      and npm treats a failing postinstall as a failed install - every image
//      build would stop there. With no schema, there is nothing to generate, so
//      this says so and passes.
//   2. A generate that cannot reach the engine download (offline, blocked
//      network) must not fail the install either. It warns and passes; CI runs
//      `npx prisma generate` itself and the typecheck gate asserts the client is
//      there, so a missing client is caught where it matters instead of here.
const { existsSync } = require("node:fs");
const { join, dirname } = require("node:path");
const { spawnSync } = require("node:child_process");

const root = process.env.POSTINSTALL_ROOT || join(__dirname, "..");
const schema = join(root, "prisma", "schema.prisma");

if (!existsSync(schema)) {
  console.log("postinstall: no prisma/schema.prisma in this tree yet, so there is nothing to generate.");
  process.exit(0);
}

const prismaCli = () => {
  if (process.env.PRISMA_GENERATE_BIN) return process.env.PRISMA_GENERATE_BIN;
  const packageJson = require.resolve("prisma/package.json");
  return join(dirname(packageJson), "build", "index.js");
};

const result = spawnSync(process.execPath, [prismaCli(), "generate", "--schema", schema], {
  cwd: root,
  stdio: "inherit",
});

if (result.status !== 0) {
  console.warn(
    `postinstall: prisma generate exited ${result.status ?? "without a status"}, so the client was not generated. ` +
      "The install continues: CI runs npx prisma generate and the typecheck gate asserts the client exists.",
  );
}

process.exit(0);
