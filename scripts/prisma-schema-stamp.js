#!/usr/bin/env node
// Writes the schema stamp the services check at boot (packages/libs/prisma/client-schema-stamp.ts).
//
// It runs wherever the client is generated, and those are two places: `scripts/postinstall.js` after
// a successful `prisma generate`, and `Dockerfile.service` after the `npx prisma generate` that
// builds the image. Both call this file rather than each carrying its own hashing, so the stamp has
// one writer and one format.
//
// It passes when there is nothing to stamp, for the same reason postinstall passes: during
// `npm ci` in the image the tree has package.json and no prisma/schema.prisma, so there is no client
// to stamp yet, and a stamp step that failed there would stop every image build.
const { createHash } = require("node:crypto");
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");

const root = process.env.PRISMA_STAMP_ROOT || join(__dirname, "..");
const schema = join(root, "prisma", "schema.prisma");
const clientDir = join(root, "node_modules", ".prisma", "client");
const stampPath = join(clientDir, "schema-stamp.json");

if (!existsSync(schema)) {
  console.log("prisma-schema-stamp: no prisma/schema.prisma in this tree yet, so there is nothing to stamp.");
  process.exit(0);
}
if (!existsSync(clientDir)) {
  console.log(`prisma-schema-stamp: no generated client at ${clientDir}, so there is nothing to stamp.`);
  process.exit(0);
}

const sha256 = createHash("sha256").update(readFileSync(schema)).digest("hex");
mkdirSync(dirname(stampPath), { recursive: true });
writeFileSync(
  stampPath,
  `${JSON.stringify({ schema: "prisma/schema.prisma", sha256, stampedAt: new Date().toISOString() }, null, 2)}\n`,
);
console.log(`prisma-schema-stamp: prisma/schema.prisma sha256:${sha256} stamped beside the generated client`);
