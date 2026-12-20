// The break-glass script: what it refuses, what it records, and the one property that makes
// it break-glass rather than a back door - no part of the app can reach it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
// Required rather than imported: the lib is plain JavaScript with no declarations, and a
// TypeScript import of it is an implicit-any error under the spec gate. This is how
// create-admin-script.spec.ts loads its own lib.
const {
  parseResetArgs,
  resetAuditRow,
  resetRefusal,
} = require("../../scripts/lib/reset-admin-2fa.js");

const root = join(__dirname, "..", "..");

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|mjs)$/.test(entry)) out.push(full);
  }
  return out;
};

describe("arguments", () => {
  it("takes an address and an explicit --yes", () => {
    const { args, errors } = parseResetArgs(["--email", "admin@example.com", "--yes"]);
    expect(errors).toEqual([]);
    expect(args).toMatchObject({ email: "admin@example.com", yes: true });
  });

  it("reports an unknown flag without echoing anything after it", () => {
    const { errors } = parseResetArgs(["--all", "secret-value"]);
    expect(errors.join(" ")).toContain("unknown argument");
    expect(errors.join(" ")).not.toContain("secret-value");
  });

  it("refuses an --email with no value", () => {
    const { errors } = parseResetArgs(["--email"]);
    expect(errors.join(" ")).toContain("--email needs an address");
  });
});

describe("refusals", () => {
  it("will not act without --yes", () => {
    expect(resetRefusal({ email: "admin@example.com", yes: false })).toMatch(/--yes/);
  });

  it("will not act without an address, or with something that is not one", () => {
    expect(resetRefusal({ email: null, yes: true })).toMatch(/--email/);
    expect(resetRefusal({ email: "not-an-address", yes: true })).toMatch(/not an address/);
  });

  it("acts when both are present", () => {
    expect(resetRefusal({ email: "admin@example.com", yes: true })).toBeNull();
  });
});

describe("the audit row", () => {
  it("names the account, the operator and what happened", () => {
    const row = resetAuditRow({
      outcome: "reset",
      email: "admin@example.com",
      accountId: "64b7f0f0f0f0f0f0f0f0f0f0",
      operator: "zeyad",
      host: "bingo-prod",
      recoveryCodesRetired: 10,
      hadFactor: true,
    });
    expect(row).toMatchObject({
      actorType: "system",
      action: "admin.mfa_reset",
      targetType: "admin",
      targetId: "64b7f0f0f0f0f0f0f0f0f0f0",
      targetLabel: "admin@example.com",
      metadata: { outcome: "reset", operator: "zeyad", host: "bingo-prod", recoveryCodesRetired: 10, hadFactor: true },
    });
  });

  it("records a run that changed nothing as a failure row, not as a reset", () => {
    const row = resetAuditRow({ outcome: "no-account", email: "nobody@example.com", operator: "zeyad" });
    expect(row.action).toBe("admin.mfa_reset_failed");
    expect(row.metadata).toMatchObject({ outcome: "no-account" });
    expect(row.targetId).toBeNull();
  });
});

describe("nothing in the app can reach it", () => {
  // The script clears a second factor. If a route, a controller or a service could call it,
  // the factor would have an off switch with an HTTP verb in front of it.
  // A mention in prose is fine - the security page tells the operator the command to run -
  // so this looks for the two shapes that would actually load it.
  const loads = (source: string): boolean =>
    /(?:import|require)\s*\(?[^\n]*reset-admin-2fa/.test(source) ||
    /from\s+["'][^"']*reset-admin-2fa/.test(source);

  it("is imported by no file under apps/ or packages/", () => {
    const offenders: string[] = [];
    for (const dir of ["apps", "packages"]) {
      for (const file of walk(join(root, dir))) {
        if (loads(readFileSync(file, "utf8"))) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("is not mentioned by any route file", () => {
    const offenders: string[] = [];
    for (const dir of ["apps"]) {
      for (const file of walk(join(root, dir))) {
        if (!file.includes("routes")) continue;
        if (readFileSync(file, "utf8").includes("reset-admin-2fa")) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
