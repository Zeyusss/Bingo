#!/usr/bin/env -S npx ts-node
/// <reference types="node" />
// Read-only: which orders owe the seller's wallet a reversal it never got.
//
// The withdrawal gate needs zero unresolved missing seller reversals before WITHDRAWALS_OPEN
// flips, read from the data rather than from the repair sweep's own report - the sweep is what
// would have missed them. This script reads two collections - `orders`, minus the rows marked
// deleted, and `ledger_entries` in full - and writes nothing.
//
// The population, the missing test, the major/minor unit boundary and the named limitation are
// all in `packages/utils/seller-reversal-inventory.ts`, beside the code they describe. Two
// sentences from it belong here because they are what a reader of the output must not miss:
//
//   - the count is an UPPER BOUND: the detector does not subtract the seller's keep, so a
//     legitimate reversal that leaves the platform fee with the seller reads as missing;
//   - a zero over an empty population says nothing about the ledger, and the script says so in
//     the output rather than leaving the number to be read as a pass.
//
// Usage:
//   DATABASE_URL='mongodb://host:port/db?replicaSet=...' npx ts-node scripts/seller-reversal-inventory.ts
//   ... --json     machine-readable
import { MongoClient } from "mongodb";
import {
  inventoryExitCode,
  inventoryReport,
  sellerReversalInventoryOf,
} from "../packages/utils/seller-reversal-inventory";

const asJson = process.argv.includes("--json");
const url = process.env.DATABASE_URL ?? "";
if (!url) {
  console.error("DATABASE_URL is not set; refusing to guess a database.");
  process.exit(2);
}

const main = async (): Promise<void> => {
  const client = await MongoClient.connect(url);
  try {
    const db = client.db();
    const orders = await db.collection("orders").find({ isDeleted: { $ne: true } }).toArray();
    const ledgerRows = await db.collection("ledger_entries").find({}).toArray();
    const result = sellerReversalInventoryOf({ orders: orders as any[], ledgerRows: ledgerRows as any[] });

    // A launch gate that always exits 0 cannot gate anything: `if inventory; then` would pass over
    // a database full of missing reversals. The code is set before either arm prints, so it follows
    // the count whichever arm ran - `--json` is the form a script reads, and a bare number with a
    // success code is exactly what this gate exists to stop handing out. The code means "look at
    // this", not "this is certainly owed"; the superset note says how far to trust the number.
    process.exitCode = inventoryExitCode(result);

    // One object, built once: the text arm prints its notes and the `--json` arm prints it whole,
    // so neither arm can carry a note the other does not.
    const report = inventoryReport(db.databaseName, result);

    if (asJson) {
      console.log(JSON.stringify(report, null, 1));
      return;
    }
    console.log(`database:            ${db.databaseName}`);
    console.log(`orders scanned:      ${result.ordersScanned}`);
    console.log(`ledger rows:         ${result.ledgerRows}`);
    console.log(`in the population:   ${result.population}`);
    console.log(`missing a reversal:  ${result.missingReversalCount}`);
    // A row the ledger never credited can never owe a reversal, so a zero beside a non-zero
    // population is only readable with this number next to it.
    console.log(`  no earning row:    ${result.populationWithoutEarning}`);
    for (const [shape, count] of Object.entries(result.missingByShape)) {
      const example = result.examples.find((row) => row.shape === shape);
      console.log(
        `  ${shape}: ${count}  e.g. ${example?.orderNumber ?? "(no number)"} ${example?.orderId} missing ${example?.missingMinor} minor`,
      );
    }
    for (const note of report.notes) console.log(note);
  } finally {
    await client.close();
  }
};

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
