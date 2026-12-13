// Row 2391: nothing creates the first admin on a fresh database.
//
// The admin-service can only change the role of a user that already exists, and promoting a
// seller needs a seller. So the first admin was hand-written into Mongo, and a row that missed a
// non-nullable field made the login route answer 500 - `loginAdmin` reads the whole users
// document, so Prisma rejects a row whose `createdAt` is null with P2032 before the password is
// ever compared. This script writes the row the way the product writes one.
//
// What is pinned here is the half a person would otherwise discover at the sign-in form: the row
// it writes, the cost it hashes at, the rule it refuses, the read it performs afterwards, and the
// fact that neither the password nor the hash is ever in what it prints.
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

import bcrypt from "bcryptjs";
// The script's own half is plain JS, which the spec tree does not type-check (`allowJs` is off
// on purpose there), so it comes in the way the other script specs take theirs.
const {
  PASSWORD_HASH_COST,
  createAdmin,
  nameFromEmail,
  normaliseEmail,
  parseArgs,
  passwordRefusal,
} = require("../../scripts/lib/create-admin.js");
import {
  PASSWORD_HASH_COST as ROUTE_HASH_COST,
  hashPassword,
} from "../../apps/auth-service/src/utils/password-hash";
import { validatePasswordStrength } from "../../apps/auth-service/src/utils/auth.helper";

const GOOD = "Abcdefg1";

const fakePrisma = (overrides: any = {}) => {
  const calls: any = { findUnique: [], create: [] };
  return {
    calls,
    users: {
      findUnique: jest.fn(async (args: any) => {
        calls.findUnique.push(args);
        if (overrides.readBackFails && !args.select) throw new Error(overrides.readBackFails);
        return overrides.existing ?? null;
      }),
      create: jest.fn(async (args: any) => {
        calls.create.push(args);
        return { id: "admin-1", email: args.data.email, name: args.data.name };
      }),
    },
  };
};

const write = (prisma: any, extra: any = {}) =>
  createAdmin({
    prisma,
    email: "First.Admin@Example.com ",
    password: GOOD,
    hashPassword: (plain: string) => hashPassword(plain),
    ...extra,
  });

describe("the first admin this script writes", () => {
  it("is an admin row at the product's own hash cost, and never the plaintext", async () => {
    const prisma = fakePrisma();

    const result = await write(prisma);

    expect(result.ok).toBe(true);
    const data = prisma.calls.create[0].data;
    expect(data.role).toBe("admin");
    expect(data.email).toBe("first.admin@example.com");
    expect(data.name).toBe("first.admin");
    // The route's cost, not a number invented here.
    expect(bcrypt.getRounds(data.password)).toBe(ROUTE_HASH_COST);
    expect(PASSWORD_HASH_COST).toBe(ROUTE_HASH_COST);
    expect(data.password).not.toContain(GOOD);
    expect(await bcrypt.compare(GOOD, data.password)).toBe(true);
  });

  it("is read back the way the login route reads it, whole document and no select", async () => {
    const prisma = fakePrisma();

    await write(prisma);

    const readBack = prisma.calls.findUnique.at(-1);
    // No `select`: the login route asks for the document, which is what makes a missing
    // non-nullable field fail there rather than here.
    expect(readBack).toEqual({ where: { email: "first.admin@example.com" } });
  });

  it("says so when the row it wrote cannot be read back, instead of leaving that to the login", async () => {
    const prisma = fakePrisma({
      readBackFails:
        "Error converting field createdAt of expected non-nullable type DateTime, found incompatible value of null.",
    });

    const result = await write(prisma);

    expect(result.ok).toBe(false);
    expect(result.code).toBe("unreadable");
    expect(result.message).toContain("createdAt");
    expect(result.message).toContain("login read");
  });
});

describe("what it refuses", () => {
  it("an account that already exists, without touching it", async () => {
    const prisma = fakePrisma({ existing: { id: "u1", role: "seller" } });

    const result = await write(prisma);

    expect(result.ok).toBe(false);
    expect(result.code).toBe("exists");
    expect(result.message).toContain("already exists");
    expect(result.message).toContain("seller");
    // A refusal with no way out sends the operator to a hand edit of the collection this
    // script exists to replace.
    expect(result.message).toContain("its own address");
    expect(prisma.calls.create).toHaveLength(0);
  });

  it("an address that is not an email, before it asks the database anything", async () => {
    const prisma = fakePrisma();

    const result = await write(prisma, { email: "not-an-address" });

    expect(result.ok).toBe(false);
    expect(result.code).toBe("bad-email");
    // No @, so nothing is echoed: this is the slot a password gets pasted into.
    expect(result.message).toContain("not an email address");
    expect(result.message).not.toContain("not-an-address");
    expect(prisma.calls.findUnique).toHaveLength(0);
    expect(prisma.calls.create).toHaveLength(0);
  });

  it("echoes a mistyped address, because that echo is the point", async () => {
    const result = await write(fakePrisma(), { email: "a@b" });

    expect(result.ok).toBe(false);
    expect(result.code).toBe("bad-email");
    expect(result.message).toContain("a@b");
  });

  it("every password the product's own validator refuses, and no others", () => {
    // The same inputs through the route's rule and through this script's. A password the
    // routes would refuse must not arrive through this door, and one they accept must not be
    // refused here - an admin who cannot set their own password later is the same dead end.
    const candidates = [
      "Ab1",
      "abcdefgh1",
      "ABCDEFGH1",
      "Abcdefgh",
      "Abcdefg1",
      "A1a" + "x".repeat(130),
      "",
      "A1b2c3d4",
      "longenough1A",
      "NOLOWER1A",
      "noupper1a",
      // The two boundaries, one character inside each. Without these, min 8 -> 6 and max 128 ->
      // 64 both left every case green: no candidate sat between 6 and 8, or between 64 and 128,
      // so a password the sign-up route refuses could arrive through this door unnoticed.
      "Abcdef1", // 7 characters, every class: the route refuses it, so this must too
      "A1a" + "x".repeat(124), // 127 characters: the route takes it, so this must too
    ];
    for (const candidate of candidates) {
      let routeRefuses = false;
      try {
        validatePasswordStrength(candidate);
      } catch {
        routeRefuses = true;
      }
      expect({ candidate, refused: passwordRefusal(candidate) !== null }).toEqual({
        candidate,
        refused: routeRefuses,
      });
    }
  });
});

describe("what it prints", () => {
  it("never carries the password or the hash, on a success or a refusal", async () => {
    const okResult = await write(fakePrisma());
    const printed = JSON.stringify(okResult);
    expect(printed).not.toContain(GOOD);
    // A bcrypt hash is 60 characters starting $2; nothing this script returns may look like one.
    expect(printed).not.toMatch(/\$2[aby]\$\d\d\$/);

    const weak = await write(fakePrisma(), { password: "weakpassword" });
    expect(weak.ok).toBe(false);
    expect(JSON.stringify(weak)).not.toContain("weakpassword");
  });
});

describe("the command line", () => {
  it("takes the email, an optional name, and a password source", () => {
    const parsed = parseArgs(["--email", "a@b.co"]);
    expect(parsed.ok).toBe(true);
    expect(parsed.args).toMatchObject({ email: "a@b.co", passwordEnv: "ADMIN_PASSWORD" });

    const named = parseArgs(["--email", "a@b.co", "--name", "Site admin", "--password-stdin"]);
    expect(named.ok).toBe(true);
    expect(named.args).toMatchObject({ name: "Site admin", passwordFromStdin: true });
  });

  it("refuses a password as an argument, because that is a secret in the shell history", () => {
    const parsed = parseArgs(["--email", "a@b.co", "--password", GOOD]);
    expect(parsed.ok).toBe(false);
    expect(parsed.message).toContain("shell history");
    expect(parsed.message).not.toContain(GOOD);
  });

  it("does not name an unknown flag either, because a password can begin with a dash", () => {
    // "A flag name is not a secret" fails for exactly one input that matters: a password pasted
    // as a positional that starts with a dash. The operator has their own command line, so the
    // class goes away instead of being narrowed.
    const flag = parseArgs(["--nope"]);
    expect(flag.ok).toBe(false);
    expect(flag.message).toContain("unknown flag");
    expect(flag.message).not.toContain("--nope");

    const dashed = parseArgs(["--email", "a@b.co", "-Str0ngPass1"]);
    expect(dashed.ok).toBe(false);
    expect(dashed.message).toContain("unknown flag");
    expect(dashed.message).not.toContain("Str0ngPass1");
    expect(dashed.message).not.toContain("-Str0");
  });

  // The shape an operator reaches by pasting the password as a positional after reading the
  // usage wrong. Measured on the first cut: `--email a@b.co Str0ngPass1` printed the password
  // back. An unknown token is never echoed - not the whole of it, and not a prefix.
  it("never echoes a token that is not a flag", () => {
    const parsed = parseArgs(["--email", "a@b.co", "Str0ngPass1"]);
    expect(parsed.ok).toBe(false);
    expect(parsed.message).toContain("not a flag");
    expect(parsed.message).not.toContain("Str0ngPass1");
    expect(parsed.message).not.toContain("Str0");
  });

  it("refuses a missing email", () => {
    expect(parseArgs([]).ok).toBe(false);
  });
});

// The library is not the program. Every case above drives the lib, so the CLI's own printing was
// untested: `console.log("pw", password)` at the top of it left the whole suite green while the
// manifest's entry says it never prints a password or its hash. These spawn it.
describe("the command the operator actually runs", () => {
  const spawn = (password: string, extraEnv: Record<string, string> = {}) =>
    require("child_process").spawnSync(
      process.execPath,
      [
        require("path").join(__dirname, "../../scripts/create-admin.mjs"),
        "--email",
        "admin@example.com",
        "--password-stdin",
      ],
      {
        input: password,
        encoding: "utf8",
        timeout: 30000,
        // No database in this run: the strong-password case stops at the first query, which is
        // where a missing DATABASE_URL is reported. Pinned empty so the case cannot reach a real
        // database on a machine that has one configured.
        env: { ...process.env, DATABASE_URL: "", ADMIN_PASSWORD: "", ...extraEnv },
      },
    );

  it("refuses a weak password with a sentence, and prints neither it nor a hash", () => {
    const run = spawn("weakpassword");
    const output = `${run.stdout}${run.stderr}`;

    expect(run.status).toBe(1);
    expect(output).toContain("No admin created:");
    expect(output).toContain("uppercase letter");
    expect(output).not.toContain("weakpassword");
    expect(output).not.toMatch(/\$2[aby]\$\d\d\$/);
  });

  it("echoes a --password-env name only when that variable exists, never from its shape", () => {
    const run = (value: string, env: Record<string, string>) => {
      const result = require("child_process").spawnSync(
        process.execPath,
        [
          require("path").join(__dirname, "../../scripts/create-admin.mjs"),
          "--email",
          "admin@example.com",
          "--password-env",
          value,
        ],
        { encoding: "utf8", timeout: 30000, env: { ...process.env, DATABASE_URL: "", ...env } },
      );
      return `${result.stdout}${result.stderr}`;
    };

    // A pasted password is never a key in the environment, so it is never printed - not the
    // mixed-case spelling, and not the all-caps one that a convention test would have let
    // through. The shape of the string does not decide this; the environment does.
    const mixed = run("Str0ngPass1", { ADMIN_PASSWORD: "" });
    expect(mixed).toContain("--password-env");
    expect(mixed).toContain("is not set in this environment");
    expect(mixed).not.toContain("Str0ngPass1");

    const allCaps = run("STR0NGPASS1", { ADMIN_PASSWORD: "" });
    expect(allCaps).toContain("is not set in this environment");
    expect(allCaps).not.toContain("STR0NGPASS1");

    // A name that is absent rather than empty is the same refusal: still no echo.
    const absent = run("ADMIN_PASSWORD", { ADMIN_PASSWORD: undefined as unknown as string });
    expect(absent).toContain("is not set in this environment");
    expect(absent).not.toContain("ADMIN_PASSWORD is empty");

    // Present but empty is the helpful case, and it names what the operator has to set.
    expect(run("ADMIN_PASSWORD", { ADMIN_PASSWORD: "" })).toContain("ADMIN_PASSWORD is empty");
  });

  it("does not print a password pasted as a positional, which is the way it gets pasted", () => {
    const run = require("child_process").spawnSync(
      process.execPath,
      [
        require("path").join(__dirname, "../../scripts/create-admin.mjs"),
        "--email",
        "admin@example.com",
        "Str0ngPass1",
      ],
      { encoding: "utf8", timeout: 30000, env: { ...process.env, DATABASE_URL: "" } },
    );
    const output = `${run.stdout}${run.stderr}`;

    expect(run.status).toBe(2);
    expect(output).toContain("not a flag");
    expect(output).not.toContain("Str0ngPass1");
    expect(output).not.toContain("Str0");
  });

  it("prints neither the password nor a hash on the path that reaches the database", () => {
    const run = spawn("Abcdefg1");
    const output = `${run.stdout}${run.stderr}`;

    // It fails, because there is no database - what matters is that the failure is a sentence
    // and that nothing it printed carries the secret it was given on stdin.
    expect(run.status).toBe(1);
    expect(output).toContain("No admin created:");
    expect(output).not.toContain("Abcdefg1");
    expect(output).not.toMatch(/\$2[aby]\$\d\d\$/);
  });
});

it("derives the display name and the address the way the write does", () => {
  expect(normaliseEmail("  A@B.CO ")).toBe("a@b.co");
  expect(nameFromEmail("first.admin@example.com")).toBe("first.admin");
  // `users.name` is non-nullable, so an address with nothing before the @ still gets one.
  expect(nameFromEmail("@example.com")).toBe("Site admin");
});
