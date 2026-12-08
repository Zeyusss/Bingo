#!/usr/bin/env node
// Run the MongoDB-backed integration specs against a real single-node replica set.
//
// The specs under tests/integration need a server that supports transactions, which a
// mock cannot provide and which the unit suite deliberately never asks for. This starts
// one, points the suite at it, and stops it again, so "run it against a real database" is
// one command instead of a paragraph of instructions:
//
//   npm run test:integration:mongo
//   npm run test:integration:mongo -- tests/integration/seller-ledger-partial-refund.spec.ts
//
// The URL matters, and this is the part that costs people time. It must carry a database
// name (`bingo_test` below): createIndexes answers InvalidNamespace (code 73) on a URL
// with no database in it, and that reads like a broken spec rather than a broken harness.
// The set is named rs0 and the connection is direct, because a single-node set is not
// discoverable through the normal topology scan.
//
// What it covers: the specs that need MongoDB. What it does not: the specs that also need
// Redis (chat, analytics and the limiter ones). No Redis is started here, and those specs
// fail without it exactly as they do without this script.
//
// mongodb-memory-server is a devDependency of this repo for this script. It is not
// borrowed from another package's tree, so a lockfile move cannot take it away.
const { spawnSync } = require("node:child_process");
const { join } = require("node:path");

const REPLICA_SET = "rs0";
const DATABASE = "bingo_test";
const root = join(__dirname, "..");

const main = async () => {
  let MongoMemoryReplSet;
  try {
    ({ MongoMemoryReplSet } = require("mongodb-memory-server"));
  } catch {
    console.error(
      "integration-with-mongo: mongodb-memory-server is not installed. Run npm install first; it is a devDependency of this repo.",
    );
    process.exit(1);
  }

  const replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, name: REPLICA_SET, storageEngine: "wiredTiger" },
  });

  // The port the set actually bound, rather than a fixed one, so two runs on one machine
  // do not fight over 27017.
  const bound = /:(\d+)/.exec(replSet.getUri())?.[1];
  if (!bound) {
    await replSet.stop();
    console.error(`integration-with-mongo: could not read a port from ${replSet.getUri()}`);
    process.exit(1);
  }
  const url = `mongodb://127.0.0.1:${bound}/${DATABASE}?replicaSet=${REPLICA_SET}&directConnection=true`;
  console.log(`integration-with-mongo: replica set ${REPLICA_SET} on port ${bound}, database ${DATABASE}`);
  console.log("integration-with-mongo: no Redis is started; specs that need it will fail here.");

  const jest = require.resolve("jest/bin/jest");
  const args = [jest, "-c", "jest.integration.config.js", ...process.argv.slice(2)];
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      MONGO_TEST_URL: url,
      DATABASE_URL: url,
      NODE_OPTIONS: process.env.NODE_OPTIONS ?? "--max-old-space-size=4096",
    },
  });

  await replSet.stop();
  process.exit(result.status === null ? 1 : result.status);
};

main().catch(async (error) => {
  console.error("integration-with-mongo:", error && error.message ? error.message : error);
  process.exit(1);
});
