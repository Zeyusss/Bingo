// Create the first admin on a database that has none.
//
//   ADMIN_PASSWORD='...' node scripts/create-admin.mjs --email admin@example.com
//   printf '%s' "$ADMIN_PASSWORD" | node scripts/create-admin.mjs --email admin@example.com --password-stdin
//
// Why this exists, and why it writes through Prisma rather than printing an insert: see the head
// of scripts/lib/create-admin.js. In short, a hand-written users document that misses a
// non-nullable field (createdAt is the one that bit) makes the login route answer 500, because
// the route reads the whole document. This writes the row with the product's own schema, hashes
// at the product's own cost, and reads it back the way the login route does before it says it
// worked.
//
// The password is never an argument and is never printed. Nothing here has a default credential:
// with no ADMIN_PASSWORD and no --password-stdin it refuses and says how to pass one.
import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import {
  PASSWORD_HASH_COST,
  USAGE,
  createAdmin,
  parseArgs,
} from "./lib/create-admin.js";

const parsed = parseArgs(process.argv.slice(2));
if (!parsed.ok) {
  console.error(parsed.message);
  process.exit(2);
}
if (parsed.args.help) {
  console.log(USAGE);
  process.exit(0);
}

const { email, name, passwordFromStdin, passwordEnv } = parsed.args;

// Whether the name is echoed is decided by the environment, not by the shape of the string. A
// variable that exists can be named - it is what the operator has to set - and a value that is
// not a key in this process's environment is reported with no content, whatever it looks like.
// Shape cannot make that call: a password pasted after --password-env is lexically an identifier
// too, and "Str0ngPass1" and "STR0NGPASS1" both pass a convention test, so an all-caps paste was
// printed by the previous cut. A pasted password is never a key, so it can never be printed.
//
// Asked of the names, not the values: Object.keys yields the variable names, so nothing secret is
// in this expression, and a read through process.env here - hasOwnProperty.call(process.env, ...)
// - is what made CodeQL report the name as logged sensitive data on this line.
const passwordVariableSet = Object.keys(process.env).includes(passwordEnv);
const password = passwordFromStdin
  ? readFileSync(0, "utf8").trim()
  : passwordVariableSet
    ? String(process.env[passwordEnv]).trim()
    : "";

if (!password) {
  console.error(
    passwordFromStdin
      ? "nothing arrived on stdin; pipe the password in, or set ADMIN_PASSWORD"
      : passwordVariableSet
        ? `${passwordEnv} is empty; set it to the password for this admin, or use --password-stdin`
        : "the variable named by --password-env is not set in this environment; nothing was written",
  );
  process.exit(2);
}

const prisma = new PrismaClient();

createAdmin({
  prisma,
  email,
  name,
  password,
  hashPassword: (plain) => bcrypt.hash(plain, PASSWORD_HASH_COST),
})
  .then(async (result) => {
    await prisma.$disconnect();
    if (!result.ok) {
      // A refusal, not a stack trace: the point of this script is that the failure is a sentence
      // and not a 500 on the sign-in form an hour later.
      console.error(`No admin created: ${result.message}.`);
      process.exit(1);
    }
    console.log(
      `Created admin ${result.admin.email} (id ${result.admin.id}, shown as "${result.admin.name}"). Sign in at the admin dashboard with that address and the password you passed.`,
    );
    process.exit(0);
  })
  .catch(async (error) => {
    await prisma.$disconnect();
    // The client's own words, flattened to one line: a unique-index refusal is something a person
    // can act on, and so is a DATABASE_URL that is not set - which fails here, on the first query,
    // rather than at construction. This is the one path the pre-check above cannot see: a race, or
    // a second writer, or a database that is not there at all.
    const reason = String(error?.message ?? error)
      .replace(/\s+/g, " ")
      .trim();
    console.error(`No admin created: ${reason}`);
    process.exit(1);
  });
