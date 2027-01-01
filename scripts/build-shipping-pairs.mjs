#!/usr/bin/env node
// Turn the carrier's published pair table into the fixture this tree ships.
//
// The table is Egypt Post's own delivery-days grid: one directed row per pair of governorates,
// with the days each of its services takes. It is the truth about delivery time, and it is the one
// thing in the shipping design that is not ours to decide - so it is committed as data, with where
// it came from and when, rather than typed into a helper.
//
//   node scripts/build-shipping-pairs.mjs <delivery-days.csv>
//
// The CSV is the long form (one row per directed pair, 12 columns). The matrix file the carrier also
// publishes carries the ordinary-parcel figure in a 27x27 grid and nothing the long form does not:
// measured against this file, every populated cell agrees and the holes are the same four, so it is
// not carried in the tree.
import { createHash } from "node:crypto";
import fs from "fs";
import path from "path";

// The committed CSV by default: the bytes the fixture was built from live in the tree, so the
// fixture is rebuildable from the repo rather than from a file somebody has to fetch first. A path
// argument still overrides it, which is how a re-download is checked against what shipped.
const DEFAULT_CSV = path.join("packages/utils/fixtures", "egypt-post-delivery-days.csv");
const csvPath = process.argv[2] ?? DEFAULT_CSV;
if (!fs.existsSync(csvPath)) {
  console.error(`no delivery-days CSV at ${csvPath}`);
  process.exit(2);
}

const parse = (line) => {
  const cells = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { cells.push(cell); cell = ""; }
    else cell += ch;
  }
  cells.push(cell);
  return cells;
};

const csvBytes = fs.readFileSync(csvPath);
// The digest of the bytes this run read, computed rather than transcribed. A digest typed into the
// provenance block is a claim about a file; this one is a statement about the file in front of it.
const csvDigest = createHash("sha256").update(csvBytes).digest("hex");
const text = csvBytes.toString("utf8").replace(/\r\n/g, "\n").trim();
const [header, ...lines] = text.split("\n");
const cols = parse(header);
const at = (row, name) => row[cols.indexOf(name)];

const rows = lines.map(parse);
const governorates = [];
const seen = new Set();
for (const row of rows) {
  const id = Number(at(row, "from_id"));
  if (seen.has(id)) continue;
  seen.add(id);
  governorates.push({ id, en: at(row, "from_governorate_en"), ar: at(row, "from_governorate_ar") });
}
governorates.sort((a, b) => a.id - b.id);

// Every directed pair the carrier publishes. Absent pairs are absent, not zero: a hole in the
// carrier's grid is a fact the promise has to answer for, so it is left out here and counted by the
// helper rather than filled with a made-up figure.
const pairs = rows
  .map((row) => [
    Number(at(row, "from_id")),
    Number(at(row, "to_id")),
    Number(at(row, "days_parcels_CP")),
    Number(at(row, "days_ems")),
  ])
  .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

const sources = [...new Set(rows.map((row) => at(row, "source_url")))];
const retrieved = [...new Set(rows.map((row) => at(row, "retrieved_at")))];

// Where the file came from, written into the fixture rather than into a note beside it: a table
// whose provenance lives somewhere else is a table nobody can check. The page serves the two tables
// through its domestic flow rather than at a stable file URL, so the files are identified by hash -
// fetch, hash, run this script, and the committed pairs must come out identical.
// The matrix is committed beside the long form as the carrier's own cross-check, and its two figures
// are constants because this script does not read it: a case hashes the committed file and compares.
const MATRIX_DIGEST = "9427541957578222ba8b1efa424a3e066b4fc1e5b7e6956a401820195d6fa995";
const MATRIX_BYTES = 2082;

const PROVENANCE = {
  sourceUrl:
    "https://egyptpost.gov.eg/ar-eg/home/eservices/%D8%A7%D8%AD%D8%B3%D8%A8-%D8%B4%D8%AD%D9%86%D8%AA%D9%83/",
  sourcePage: "Egypt Post, \"احسب شحنتك\" (calculate your shipment) - the domestic option, \"شحنة محلية\"",
  retrievedAt: "2027-01-01T13:45+02:00",
  howToRetrieve:
    "The page serves the two tables through the domestic flow (choose شحنة محلية) rather than at a stable file URL, so the files are identified by hash rather than linked. Fetch the page above, follow the domestic option, and download the delivery-days table and the parcels matrix. Then hash each file and compare to `files` below, and run `node scripts/build-shipping-pairs.mjs <delivery-days.csv>` - the committed pairs must come out identical.",
  files: {
    deliveryDays: {
      role: "long form, one row per directed pair and service: from, to, service, days",
      filename: "egypt-post-delivery-days.csv",
      sha256: csvDigest,
      bytes: csvBytes.length,
    },
    parcelsMatrix: {
      role: "the carrier's own matrix view of the same figures, read only to check the long form against it",
      filename: "egypt-post-parcels-matrix.csv",
      sha256: MATRIX_DIGEST,
      bytes: MATRIX_BYTES,
    },
  },
  notes: [
    "The four absent directed pairs are (11,27), (27,11), (22,26), (26,22) - Matrouh and South Sinai, Aswan and North Sinai. They are holes in the carrier's table, not transcription losses: the matrix view has them blank too.",
    "The fixture carries two of the carrier's four figures for each pair - `days_parcels_CP` and `days_ems` - as the pair's third and fourth numbers. EMS is exactly one day faster than parcels in all 725 pairs, which is why the carrier publishes a separate express figure at all. EasyBox equals EMS in all 725 rows, so it is the same population rather than a third one, and it is not carried; registered prints equals parcels in all 725 rows, so it is not carried either. The promise reads the parcels column, because that is the service an order ships on.",
    "The matrix agrees with the long form in all 725 cells it carries.",
  ],
};

const fixture = {
  // Where this came from. A figure with no source is a figure nobody can re-check, and this one is
  // a carrier's promise about time, which changes.
  sourceUrl: sources.length === 1 ? sources[0] : sources,
  retrievedAt: retrieved.length === 1 ? retrieved[0] : retrieved,
  // The service the promise uses, and the one it does not. Ordinary parcels is what the price buys;
  // express is a different product at a different price, so its days are carried for the day it is
  // sold and are never promised on a parcels order.
  promisedService: "parcels",
  governorates,
  pairs,
  provenance: PROVENANCE,
};

// A TypeScript module rather than a `.json`, because a JSON import has to be named in every
// project's file list and `packages/**/*` does not match it: the first next app to reach this file
// failed its type check on exactly that. A module is in the list by the pattern that already covers
// the folder.
const out = path.join("packages/utils/fixtures", "egypt-post-pairs.ts");
fs.writeFileSync(
  out,
  "// Generated by scripts/build-shipping-pairs.mjs from the carrier's published table. Do not edit by\n" +
    "// hand: run the script against a re-downloaded CSV instead, and check the provenance block it writes.\n" +
    `export const EGYPT_POST_PAIRS = ${JSON.stringify(fixture, null, 1)};\n\nexport default EGYPT_POST_PAIRS;\n`,
);
const directed = governorates.length * governorates.length;
console.log(
  `wrote ${out}: ${governorates.length} governorates, ${pairs.length} directed pairs of ${directed} (${directed - pairs.length} absent)`,
);
