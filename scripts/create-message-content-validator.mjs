// Row 119, the guard: a validator on the message collection that refuses a
// stored `content` which is not a string.
//
// The repair script (scripts/backfill-message-content.mjs) cleans the rows that
// are already there. This is what keeps new ones from arriving: MongoDB stores
// whatever a writer sends, Prisma's schema does not constrain it, and the two
// application-level checks - the socket's message_not_text and the Kafka
// consumer's isValidMessage - are bypassed by exactly the writes that caused
// this row. The collection-level rule is the one that holds for every writer,
// including a raw one.
//
// Prisma does not manage this. `prisma db push` builds indexes from the schema
// and does not create validators, and it does not remove one either, so this runs
// as a deploy step after the repair:
//
//   node scripts/backfill-message-content.mjs            # must report 0 rows
//   node scripts/create-message-content-validator.mjs
//
// `content` is String? in the schema, so the rule is string or null, and a
// document with no `content` field at all is allowed - that is a message with no
// body, which the reads already handle.
//
// Installing it twice is safe: an identical validator is reported and nothing is
// written. A different validator already on the collection is not overwritten
// silently; this refuses and prints what is there, because replacing someone
// else's rule with this one is a decision, not a deploy step.
import { PrismaClient } from "@prisma/client";
import { databaseName } from "./lib/db-name.mjs";
import { createRequire as createEsmRequire } from "node:module";
const requireFromEsm = createEsmRequire(import.meta.url);
const { assertTestDatabase } = requireFromEsm("../tests/support/test-database.js");
// This script writes a validator and deletes its probe row: it may only run against a
// database whose name says it is a test database.
assertTestDatabase(process.env.DATABASE_URL, "scripts/create-message-content-validator.mjs");

const COLLECTION = "message";

const VALIDATOR = {
  $jsonSchema: {
    bsonType: "object",
    properties: {
      content: { bsonType: ["string", "null"] },
    },
  },
};

// Strict: an insert is checked, and so is an update to a document that already
// satisfies the rule. Nothing in the collection is exempt - the repair has run.
const OPTIONS = { validator: VALIDATOR, validationLevel: "strict", validationAction: "error" };

const NON_TEXT = { content: { $ne: null, $not: { $type: "string" } } };

const prisma = new PrismaClient();

const collectionOptions = async () => {
  const listed = await prisma.$runCommandRaw({
    listCollections: 1,
    filter: { name: COLLECTION },
    nameOnly: false,
  });
  const first = (listed?.cursor?.firstBatch ?? [])[0];
  return first ? { exists: true, options: first.options ?? {} } : { exists: false, options: {} };
};

const sameValidator = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const main = async () => {
  console.log(`database: ${await databaseName(prisma)}`);

  const counted = await prisma.$runCommandRaw({ count: COLLECTION, query: NON_TEXT });
  const remaining = Number(counted?.n ?? 0);
  if (remaining > 0) {
    console.error(
      `${remaining} message row(s) still store a content that is not text. Run scripts/backfill-message-content.mjs --apply first: ` +
        "a validator over these rows would not stop them being written, it would only stop them being updated.",
    );
    return 1;
  }

  const current = await collectionOptions();
  if (current.exists && sameValidator(current.options.validator, VALIDATOR)) {
    console.log(`${COLLECTION} already carries this validator; nothing to do.`);
    return 0;
  }
  if (current.exists && current.options.validator) {
    console.error(
      `${COLLECTION} already carries a different validator. Not overwriting it. It is:\n` +
        JSON.stringify(current.options.validator, null, 2),
    );
    return 1;
  }

  if (current.exists) {
    await prisma.$runCommandRaw({ collMod: COLLECTION, ...OPTIONS });
  } else {
    // A collection nothing has written yet has no options to modify.
    await prisma.$runCommandRaw({ create: COLLECTION, ...OPTIONS });
  }

  // The reply said ok; the collection says whether the rule is there.
  const after = await collectionOptions();
  if (!sameValidator(after.options.validator, VALIDATOR)) {
    console.error(`${COLLECTION} does not carry the validator after the command. Check the server log before deploying.`);
    return 1;
  }

  // And the rule has to refuse what it is for. One write, then it is removed by
  // its own id: a validator that is present but not enforced reads exactly like a
  // working one from listCollections.
  //
  // A refused write is not a thrown error on this path: `$runCommandRaw` answers
  // with the server's reply, so a validation failure arrives as ok:1 with n:0 and
  // a writeErrors entry carrying code 121. Reading only the throw would call an
  // enforced validator broken.
  const probeId = "row119validatorprobe";
  let refused = false;
  try {
    const reply = await prisma.$runCommandRaw({
      insert: COLLECTION,
      documents: [{ _id: probeId, content: { not: "text" } }],
    });
    const writeErrors = Array.isArray(reply?.writeErrors) ? reply.writeErrors : [];
    refused = writeErrors.some((error) => Number(error?.code) === 121);
  } catch (error) {
    refused = /121|validation/i.test(String(error?.message ?? error));
  }
  if (!refused) {
    await prisma.$runCommandRaw({ delete: COLLECTION, deletes: [{ q: { _id: probeId }, limit: 1 }] });
    console.error(
      `${COLLECTION} accepted a document whose content is an object. The validator is present but not enforced; do not deploy on it.`,
    );
    return 1;
  }

  console.log(`${COLLECTION} now refuses a content that is not a string (probe write refused).`);
  return 0;
};

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error("create-message-content-validator failed:", error?.message ?? error);
    await prisma.$disconnect();
    process.exit(1);
  });
