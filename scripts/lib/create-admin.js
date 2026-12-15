// The first admin on an empty database, written the way the product writes one.
//
// Nothing seeds a staff account: the admin-service's `addNewAdmin` only changes the role of a
// user that already exists, `promoteSellerToAdmin` needs a seller that already exists, and both
// are behind an admin-only route. So on a brand-new database the first admin has no path, and
// hand-writing the document in the shell is how it was done - which fails on the login screen as
// a 500, not as "this row is incomplete": `loginAdmin` reads the whole users document
// (`findUnique` with no select), Prisma validates every non-nullable field on the way out, and a
// row whose `createdAt` is null throws P2032 inside the login handler.
//
// This file is the testable half: the arguments, the password rule, the hash cost and the write.
// `scripts/create-admin.mjs` is the shell around it - Prisma, bcrypt and the terminal.
//
// Two constants are duplicated from the TypeScript the product runs, and a spec pins each pair
// together so neither can drift: PASSWORD_HASH_COST from
// apps/auth-service/src/utils/password-hash.ts, and the password rule from
// validatePasswordStrength in apps/auth-service/src/utils/auth.helper.ts.

/** The cost every route in auth-service writes. Pinned by tests/unit/create-admin-script.spec.ts. */
export const PASSWORD_HASH_COST = 10;

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

/**
 * Why this password would be refused at sign-up, or null when it would not.
 *
 * The same rules the product's own validator applies, so an admin created here can change their
 * password through the routes and a password the routes would refuse cannot arrive through this
 * door. A looser rule here would be a way into the product that the product itself does not offer.
 */
export const passwordRefusal = (password) => {
  if (typeof password !== "string" || password.length === 0) {
    return "the password is empty";
  }
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `the password must be at least ${PASSWORD_MIN_LENGTH} characters long`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `the password must be at most ${PASSWORD_MAX_LENGTH} characters long`;
  }
  if (!/[A-Z]/.test(password)) return "the password must contain at least one uppercase letter";
  if (!/[a-z]/.test(password)) return "the password must contain at least one lowercase letter";
  if (!/[0-9]/.test(password)) return "the password must contain at least one number";
  return null;
};

// Deliberately the loose shape the routes accept: one @, something either side, a dot in the
// domain. The address is a label a person types; the unique index is the real guard.
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const normaliseEmail = (email) => String(email ?? "").trim().toLowerCase();

/**
 * The name an admin row carries when the caller did not give one. `users.name` is non-nullable,
 * so there is no "leave it out" option - a row written without it is a row the login read fails.
 */
export const nameFromEmail = (email) => {
  const local = normaliseEmail(email).split("@")[0];
  return local ? local : "Site admin";
};

/**
 * Write the first admin, or say why not.
 *
 * Every refusal is a sentence for the person running it, and none of them carries a password or a
 * hash: this result is printed, and a secret printed once is a secret in a log.
 *
 * The read after the write is the login route's own read - the whole document, no select - so a
 * row this script cannot produce is a row the sign-in form would answer 500 to, and the script
 * says so here instead of leaving that for the first person who tries to log in.
 */
export const createAdmin = async ({ prisma, email, password, name, hashPassword }) => {
  const address = normaliseEmail(email);
  if (!EMAIL_SHAPE.test(address)) {
    // Echoed only when it is address-shaped, because that is when the echo helps: a typo in a
    // domain. Anything else - a password pasted after --email - is reported with no content.
    return {
      ok: false,
      code: "bad-email",
      message: address.includes("@")
        ? `"${address}" is not an email address`
        : "the value after --email is not an email address (it has no @); nothing was written",
    };
  }

  const refusal = passwordRefusal(password);
  if (refusal) return { ok: false, code: "weak-password", message: refusal };

  const existing = await prisma.users.findUnique({
    where: { email: address },
    select: { id: true, role: true },
  });
  if (existing) {
    // A refusal with the way out in it. Without one, the next move for an operator whose
    // address already has a users row is a hand edit of the same collection this script
    // exists to replace - and there is no `--promote-existing` on purpose: this door is the
    // first admin, not a way to grant a role.
    return {
      ok: false,
      code: "exists",
      message:
        `an account with ${address} already exists (role ${existing.role}); this script never changes an existing account. ` +
        `Give the admin its own address, or change this account's role from the admin dashboard once an admin exists.`,
    };
  }

  const hashed = await hashPassword(password);
  const created = await prisma.users.create({
    data: {
      name: name ? String(name) : nameFromEmail(address),
      email: address,
      // The value every lookup asks for, written with the address itself. The script has its own
      // copy of the one-liner (this file is plain JS), and a spec holds the two together.
      emailNormalised: address,
      password: hashed,
      role: "admin",
    },
    select: { id: true, email: true, name: true },
  });

  // The login route's read: no select, so Prisma validates every non-nullable field.
  try {
    await prisma.users.findUnique({ where: { email: address } });
  } catch (error) {
    return {
      ok: false,
      code: "unreadable",
      message: `the row was written but the login read of it fails: ${error?.message ?? error}`,
    };
  }

  return { ok: true, admin: created };
};

/**
 * The command line, as an object or a refusal.
 *
 * There is no `--password`: an argument lands in shell history and in the process list, and this
 * is the one account whose password opens everything. It comes from the environment or from
 * stdin, which is what DEPLOY.md already tells a person to do by hand.
 */
export const parseArgs = (argv) => {
  const args = { email: "", name: "", passwordFromStdin: false, passwordEnv: "ADMIN_PASSWORD", help: false };
  const rest = [...argv];
  while (rest.length) {
    const flag = rest.shift();
    if (flag === "--help" || flag === "-h") {
      args.help = true;
      continue;
    }
    if (flag === "--email") {
      args.email = rest.shift() ?? "";
      continue;
    }
    if (flag === "--name") {
      args.name = rest.shift() ?? "";
      continue;
    }
    if (flag === "--password-env") {
      args.passwordEnv = rest.shift() ?? "ADMIN_PASSWORD";
      continue;
    }
    if (flag === "--password-stdin") {
      args.passwordFromStdin = true;
      continue;
    }
    if (flag === "--password" || flag.startsWith("--password=")) {
      // The value after `--password=` is a secret, so it is never echoed: this refusal names
      // the door and nothing else.
      return {
        ok: false,
        message:
          "a password on the command line lands in your shell history and in the process list; set ADMIN_PASSWORD (or pass --password-stdin) instead",
      };
    }
    if (flag.startsWith("-")) {
      // Not named either. "A flag name is not a secret" is an assumption that fails for the one
      // input that matters: a password pasted as a positional beginning with a dash. The
      // operator has their own command line in front of them, so the sentence costs nothing and
      // the class goes away instead of being narrowed.
      return {
        ok: false,
        message: "an unknown flag was given; see --help for the flags this script takes",
      };
    }
    // Anything else is a token the script did not expect, and the likeliest one is a password
    // pasted as a positional by someone who read the usage wrong. It is never echoed - not the
    // token, and not its first character: this is the one input shape where a secret could
    // reach a terminal through this script.
    return {
      ok: false,
      message:
        "an argument that is not a flag was given; the address goes after --email and the password comes from ADMIN_PASSWORD or stdin - see --help",
    };
  }
  if (args.help) return { ok: true, args };
  if (!args.email) return { ok: false, message: "no email given; see --help" };
  if (!args.passwordFromStdin && !args.passwordEnv) {
    return { ok: false, message: "no password source; see --help" };
  }
  return { ok: true, args };
};

export const USAGE = `Create the first admin on a database that has none.

  ADMIN_PASSWORD='...' node scripts/create-admin.mjs --email admin@example.com
  printf '%s' "$ADMIN_PASSWORD" | node scripts/create-admin.mjs --email admin@example.com --password-stdin

Options:
  --email <address>        the admin's email (required)
  --name <name>            what the dashboard shows; defaults to the part before the @
  --password-stdin         read the password from stdin instead of the environment
  --password-env <NAME>    read the password from this variable (default ADMIN_PASSWORD)
  --help                   this text

The password is never taken as an argument and never printed, and neither is any
argument this script did not recognise as one of its own flags: an unknown flag, an
unexpected positional, a value after --email with no @ in it and a value after
--password-env that is not a variable set in this environment are all reported
without being echoed.

It must satisfy the product's own rule: 8 to 128 characters with an uppercase letter, a lowercase letter
and a number, and it is trimmed of leading and trailing whitespace before it is hashed -
a trailing space typed here is not part of the password the form will check. The script
refuses an existing account rather than changing its role.

Two limits worth knowing before you pick a door:
  - ADMIN_PASSWORD is an environment variable: it is readable from /proc/<pid>/environ by
    the same user and by root for as long as the process lives, and it can land in a core
    dump. --password-stdin does not have that property, which is why it exists.
  - when the database refuses, the last line printed is the database client's own error
    message, which this script passes through rather than rewrites.`;
