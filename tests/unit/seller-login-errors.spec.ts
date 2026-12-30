// Both ways a seller login can fail must look the same from outside. A wrong
// password answered 400 (ValidationError) while an unknown email answered 401
// (AuthError), so the status code told the caller which addresses have accounts.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("bcryptjs", () => ({
  __esModule: true,
  default: { compare: jest.fn(), hash: jest.fn(), getRounds: jest.fn() },
  compare: jest.fn(),
  hash: jest.fn(),
  getRounds: jest.fn(),
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    users: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  },
}));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), incr: jest.fn(), expire: jest.fn(), ttl: jest.fn() },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/libs/validation/country", () => ({ validateCountry: jest.fn(), isSupportedCountry: jest.fn(() => true) }));

import bcrypt from "bcryptjs";
import prisma from "@packages/libs/prisma";
import { loginSeller } from "../../apps/auth-service/src/controllers/auth/seller";

const db = prisma as any;
const compare = bcrypt.compare as unknown as jest.Mock;

const run = async (email: string, password: string) => {
  const next = jest.fn();
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  // The success path clears and sets cookies; without these a login that gets
  // all the way there would throw on the response mock instead.
  res.clearCookie = jest.fn().mockReturnValue(res);
  res.cookie = jest.fn().mockReturnValue(res);
  await loginSeller({ body: { email, password } } as any, res, next);
  return { next, res };
};

const statusOf = (next: jest.Mock) => {
  const error = next.mock.calls[0]?.[0];
  return error ? (error.statusCode ?? error.status ?? error.constructor?.name) : `no error, res ${200}`;
};

describe("seller login failures", () => {
  beforeEach(() => jest.clearAllMocks());

  it("answers an unknown email and a wrong password the same way", async () => {
    // no seller with this address
    db.sellers.findMany.mockResolvedValue([]);
    compare.mockResolvedValue(false);
    const unknown = await run("nobody@example.test", "whatever");

    // the seller exists but the password is wrong
    db.sellers.findUnique.mockResolvedValue({
      id: "seller-1",
      email: "seller@example.test",
      password: "$2b$10$hash",
      isBlocked: false,
      isDeleted: false,
    });
    compare.mockResolvedValue(false);
    const wrong = await run("seller@example.test", "wrong");

    expect(statusOf(wrong.next)).toBe(statusOf(unknown.next));
    expect(statusOf(unknown.next)).toBe(401);
    expect(wrong.next.mock.calls[0][0].message).toBe(unknown.next.mock.calls[0][0].message);
    expect(wrong.res.status).not.toHaveBeenCalled();
  });
});

describe("rehashing the stored hash at the shared cost", () => {
  const stored = "$2b$12$oldhash";
  const sellerRow = {
    id: "seller-1",
    email: "seller@example.test",
    password: stored,
    isBlocked: false,
    isDeleted: false,
    tokenVersion: 0,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    // Reaching the success path signs tokens, which needs the secrets the service
    // reads at call time.
    process.env.ACCESS_TOKEN_SECRET = "test-secret";
    process.env.REFRESH_TOKEN_SECRET = "test-refresh-secret";
    (bcrypt as any).getRounds.mockReturnValue(12);
    (bcrypt as any).hash.mockResolvedValue("$2b$10$newhash");
    compare.mockResolvedValue(true);
  });

  it("writes only while the row still holds the hash it checked", async () => {
    db.sellers.findMany.mockResolvedValue([sellerRow]);

    const { res } = await run("seller@example.test", "Correct1!");

    expect(res.status).toHaveBeenCalledWith(200);
    // The password column in the where is the guard: a password change that
    // landed between the read and this write makes the update match nothing,
    // instead of putting the old password back.
    expect(db.sellers.updateMany).toHaveBeenCalledWith({
      where: { id: "seller-1", password: stored },
      data: { password: "$2b$10$newhash" },
    });
  });

  it("writes nothing for an account that is not being let in", async () => {
    db.sellers.findMany.mockResolvedValue([{ ...sellerRow, isBlocked: true }]);

    const { res } = await run("seller@example.test", "Correct1!");

    expect(res.status).toHaveBeenCalledWith(403);
    expect(db.sellers.updateMany).not.toHaveBeenCalled();
    expect((bcrypt as any).hash).not.toHaveBeenCalled();
  });
});

describe("a seller row this build cannot read", () => {
  // `sellers.verificationStatus` is a Prisma enum, so a row carrying a value outside it cannot be
  // deserialized at all: the whole read throws before the password is checked, and the login
  // answered 500 "Internal Server Error". Measured on the live stack as a pair minutes apart with
  // the same credentials: out-of-enum gives the 500, a legal status gives 200 "Login Successful!".
  const sellerRow = {
    id: "seller-1",
    email: "seller@example.test",
    password: "$2b$12$stored",
    name: "Seller One",
    isBlocked: false,
    isDeleted: false,
    tokenVersion: 0,
  };
  // Captured, not written by hand. On 2026-12-16 a sellers row was seeded with
  // verificationStatus "Verified" through the raw driver, read back to confirm the value, then read
  // through @prisma/client 6.10.1 with the enum selected: the client throws this, with the leading
  // invocation line and quotes round both the value and the enum name. The hand-written fixture
  // this file used before had no quotes round the enum name, which is why it stayed green while the
  // live stack answered 500.
  const CAPTURED =
    "\nInvalid `prisma.sellers.findMany()` invocation:\n\n\nValue 'Escalated' not found in enum 'VerificationStatus'";
  const unreadable = () => {
    const error: any = new Error(CAPTURED);
    error.name = "PrismaClientUnknownRequestError";
    return error;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ACCESS_TOKEN_SECRET = "test-secret";
    process.env.REFRESH_TOKEN_SECRET = "test-refresh-secret";
    (bcrypt as any).getRounds.mockReturnValue(12);
    (bcrypt as any).hash.mockResolvedValue("$2b$10$newhash");
  });

  it("refuses an out-of-enum row by name, and a legal row still logs in", async () => {
    // The pair, in one case: the same credentials against the two rows.
    db.sellers.findMany.mockRejectedValueOnce(unreadable()).mockResolvedValueOnce([sellerRow]);
    compare.mockResolvedValue(true);
    const broken = await run("seller@example.test", "Correct1!");

    expect(broken.res.status).toHaveBeenCalledWith(409);
    expect(broken.res.json).toHaveBeenCalledWith({
      status: "error",
      message:
        "We can't open your seller account because its verification record needs correcting. Please contact support with the email you signed up with, and they will fix it.",
      accountStateUnreadable: true,
    });
    // The refusal is not an exception reaching the handler, which is what the seller saw.
    expect(broken.next).not.toHaveBeenCalled();

    jest.clearAllMocks();
    process.env.ACCESS_TOKEN_SECRET = "test-secret";
    process.env.REFRESH_TOKEN_SECRET = "test-refresh-secret";
    (bcrypt as any).getRounds.mockReturnValue(12);
    (bcrypt as any).hash.mockResolvedValue("$2b$10$newhash");
    db.sellers.findMany.mockResolvedValue([sellerRow]);
    compare.mockResolvedValue(true);
    const legal = await run("seller@example.test", "Correct1!");

    expect(legal.res.status).toHaveBeenCalledWith(200);
    expect(legal.res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Login Successful!" }),
    );
  });

  it("names the seller and the value in the log, and neither in the response", async () => {
    const logged = jest.spyOn(console, "error").mockImplementation(() => {});
    db.sellers.findMany.mockRejectedValueOnce(unreadable()).mockResolvedValueOnce([sellerRow]);
    compare.mockResolvedValue(true);

    const { res } = await run("seller@example.test", "Correct1!");

    const line = logged.mock.calls.map((call) => String(call[0])).find((text) => /Escalated/.test(text)) ?? "";
    expect(line).toContain("seller-1");
    expect(line).toContain("Escalated");
    // The seller is told what to do, not what the database holds.
    const body = JSON.stringify(res.json.mock.calls[0]?.[0] ?? {});
    expect(body).not.toContain("Escalated");
    expect(body).not.toContain("verificationStatus");
    logged.mockRestore();
  });

  it("names the offending value in the log whichever way the client words the message", async () => {
    // The value exists nowhere else - the column cannot be read, which is the failure - so the log
    // line is the operator's only handle for the hand fix. A Prisma version that rewords this
    // message would otherwise degrade the line silently to a sentence naming no value, so both
    // wordings are pinned, and so is the fallback's absence.
    // The first is the captured message above, verbatim: the shape the installed client produces.
    // The others are rewordings this build does not produce today but must not go silent on - a
    // client that drops the quotes round the enum name, or round the value, still names the value.
    const wordings = [
      CAPTURED,
      "Value 'Escalated' not found in enum VerificationStatus",
      "Value Escalated not found in enum VerificationStatus",
    ];
    for (const wording of wordings) {
      const logged = jest.spyOn(console, "error").mockImplementation(() => {});
      const error: any = new Error(wording);
      error.name = "PrismaClientUnknownRequestError";
      db.sellers.findMany.mockRejectedValueOnce(error).mockResolvedValueOnce([sellerRow]);
      compare.mockResolvedValue(true);

      await run("seller@example.test", "Correct1!");

      const line = logged.mock.calls.map((call) => String(call[0])).find((text) => /Escalated/.test(text)) ?? "";
      expect(line).toContain("(Escalated)");
      expect(line).not.toContain("value not named in the error");
      logged.mockRestore();
      db.sellers.findMany.mockReset();
    }
  });

  it("answers a wrong-typed row with the same refusal as an out-of-enum one", async () => {
    // Two spellings of one fault. A value outside the enum throws the unknown-request error the
    // guard was built for; a value of the wrong TYPE throws a known request error with code P2023,
    // and the guard recognised only the first - so the second escaped the catch and answered 500,
    // while the admin panel read the same row, called it repairable and offered the repair. The
    // seller is told the same thing either way, and the log names the row for the hand fix.
    //
    // The message is modelled on P2023's lead-in rather than captured: the client's sentence for a
    // failed conversion begins "Inconsistent column data" and names the field. What the case pins
    // is the guard's bound - the lead-in AND this field - which is the shape the panel's recogniser
    // asks for, so the two surfaces recognise the same set by construction.
    const wrongType: any = new Error(
      "\nInvalid `prisma.sellers.findMany()` invocation:\n\n\nInconsistent column data: Could not convert the value in field `verificationStatus` to the enum `VerificationStatus`.",
    );
    wrongType.name = "PrismaClientKnownRequestError";
    wrongType.code = "P2023";
    const logged = jest.spyOn(console, "error").mockImplementation(() => {});
    // Counted rather than queued: a once-chain left half-consumed by a failing case leaks into the
    // next one, and the next one would then red for a reason that is not its own.
    let calls = 0;
    db.sellers.findMany.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw wrongType;
      return [sellerRow];
    });
    compare.mockResolvedValue(true);

    const { res, next } = await run("seller@example.test", "Correct1!");

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message:
        "We can't open your seller account because its verification record needs correcting. Please contact support with the email you signed up with, and they will fix it.",
      accountStateUnreadable: true,
    });
    // Not an exception reaching the handler, which is the 500 this closes.
    expect(next).not.toHaveBeenCalled();
    const line = logged.mock.calls.map((call) => String(call[0])).find((text) => /seller-1/.test(text)) ?? "";
    expect(line).toContain("this build cannot read");
    // The value is not invented for a message that does not name one.
    expect(line).toContain("value not named in the error");
    logged.mockRestore();
    db.sellers.findMany.mockReset();
  });

  it("still reaches the handler when the database cannot be reached", async () => {
    // The rule at `seller.ts:642-643`, pinned by a case instead of by the comment that states it:
    // "a database that cannot be reached must keep reaching the handler as the 500 it is". A
    // connection failure is Prisma's own error and carries a Prisma client name, so it passes the
    // ownership gate - what keeps it out of the refusal is the message, which is about the server
    // and names neither this field nor this enum. Without this case, an arm that treated any
    // client error as an unreadable row would tell every seller whose database blinked that their
    // verification record needs correcting, and nothing in the file would notice.
    const unreachable: any = new Error(
      "\nInvalid `prisma.sellers.findMany()` invocation:\n\n\nCan't reach database server at `localhost:27017`\n\nPlease make sure your database server is running at `localhost:27017`.",
    );
    unreachable.name = "PrismaClientInitializationError";
    let calls = 0;
    db.sellers.findMany.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw unreachable;
      return [sellerRow];
    });
    compare.mockResolvedValue(true);

    const { res, next } = await run("seller@example.test", "Correct1!");

    expect(res.status).not.toHaveBeenCalledWith(409);
    expect(next).toHaveBeenCalledWith(unreachable);
    // The narrow read is what makes the difference observable: a guard that recognised this error
    // would answer by name instead of throwing.
    expect(calls).toBe(1);
    db.sellers.findMany.mockReset();
  });

  it("keeps the identity gate: prose quoting the enum, outside a Prisma error, still escapes", async () => {
    // The gate that makes the phrase tests safe, and the one this cut widened - from one error name
    // to any Prisma client error or a P2023 code. A guard that accepted the phrase from anything
    // would let a message that merely quotes it refuse a login by name, which is how a healthy row
    // gets told its record needs correcting. The narrow read succeeds here, so a widened gate would
    // answer 409 instead of rethrowing.
    const prose: any = new Error("Value 'Escalated' not found in enum 'VerificationStatus'");
    prose.name = "Error";
    let calls = 0;
    db.sellers.findMany.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw prose;
      return [sellerRow];
    });
    compare.mockResolvedValue(true);

    const { res, next } = await run("seller@example.test", "Correct1!");

    expect(res.status).not.toHaveBeenCalledWith(409);
    expect(next).toHaveBeenCalledWith(prose);
    db.sellers.findMany.mockReset();
  });

  it("does not read a wrong-typed column as this one when the message names another field", async () => {
    // The new arm's bound, which is the half most easily widened: P2023 covers every column the
    // client cannot convert, so an unbounded arm would tell a seller their verification record is
    // at fault for a bad value in a field this panel cannot repair. The narrow read succeeds here,
    // which is what makes the difference observable - a widened catch would refuse by name instead
    // of rethrowing.
    const otherField: any = new Error(
      "\nInvalid `prisma.sellers.findMany()` invocation:\n\n\nInconsistent column data: Could not convert the value in field `shopCategory` to the enum `ShopCategory`.",
    );
    otherField.name = "PrismaClientKnownRequestError";
    otherField.code = "P2023";
    let calls = 0;
    db.sellers.findMany.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw otherField;
      return [sellerRow];
    });
    compare.mockResolvedValue(true);

    const { res, next } = await run("seller@example.test", "Correct1!");

    expect(res.status).not.toHaveBeenCalledWith(409);
    expect(next).toHaveBeenCalledWith(otherField);
    db.sellers.findMany.mockReset();
  });

  it("answers a blocked seller with the restriction, not with a verification record to correct", async () => {
    // The row is blocked AND carries a status this build cannot read. Both facts are true, and the
    // restriction is the one that decides the answer: the ordinary path refuses a blocked seller
    // after the password, and this path reaches the same row with the same flags. Naming the
    // record instead sends the seller - and support - to the wrong problem.
    db.sellers.findMany
      .mockRejectedValueOnce(unreadable())
      .mockResolvedValueOnce([{ ...sellerRow, isBlocked: true }]);
    compare.mockResolvedValue(true);

    const blocked = await run("seller@example.test", "Correct1!");

    expect(blocked.res.status).toHaveBeenCalledWith(403);
    expect(blocked.res.json).toHaveBeenCalledWith({
      message: "Your account is currently restricted. Please contact support or the site administration for assistance.",
      restricted: true,
    });
    expect(blocked.res.status).not.toHaveBeenCalledWith(409);
    expect(blocked.next).not.toHaveBeenCalled();
  });

  it("logs the seller and the unreadable value even when the answer is the restriction", async () => {
    // The log is the only place support can learn the record is broken as well as the account
    // blocked. It used to sit below the blocked branch, so the early return suppressed it on
    // exactly the rows that need both facts - an operator lifted the block and the seller met the
    // 409 on the next login with nothing in the log to explain it.
    const logged = jest.spyOn(console, "error").mockImplementation(() => {});
    db.sellers.findMany
      .mockRejectedValueOnce(unreadable())
      .mockResolvedValueOnce([{ ...sellerRow, isBlocked: true }]);
    compare.mockResolvedValue(true);

    const blocked = await run("seller@example.test", "Correct1!");

    expect(blocked.res.status).toHaveBeenCalledWith(403);
    const said = logged.mock.calls.map((call) => String(call[0])).join("\n");
    expect(said).toContain("seller-1");
    expect(said).toContain("Escalated");
    expect(said).toContain("answered with the restriction");
    logged.mockRestore();
  });

  it("treats a deleted seller the same way, since the row carries both flags", async () => {
    db.sellers.findMany
      .mockRejectedValueOnce(unreadable())
      .mockResolvedValueOnce([{ ...sellerRow, isDeleted: true }]);
    compare.mockResolvedValue(true);

    const deleted = await run("seller@example.test", "Correct1!");

    expect(deleted.res.status).toHaveBeenCalledWith(403);
    expect(deleted.res.json).toHaveBeenCalledWith({
      message: "Your account is currently restricted. Please contact support or the site administration for assistance.",
      restricted: true,
    });
    expect(deleted.res.status).not.toHaveBeenCalledWith(409);
  });

  it("answers as an unknown address when the readable read finds no row", async () => {
    // The first read threw on the enum and the narrow read found nothing, so the throw was not
    // about a row this address owns. Falling through to the 409 would name a record that does not
    // exist; answering as an unknown address keeps the two indistinguishable.
    // Both narrow reads answer empty: the helper asks the normalised column first and the stored
    // forms second, and a case that only answers one of them throws inside the helper instead of
    // reaching the branch it is about.
    db.sellers.findMany
      .mockRejectedValueOnce(unreadable())
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    compare.mockResolvedValue(false);

    const gone = await run("seller@example.test", "Correct1!");

    expect(statusOf(gone.next)).toBe(401);
    expect(gone.res.status).not.toHaveBeenCalledWith(409);
  });

  it("answers as an unknown address when the readable read finds two rows", async () => {
    // Two rows hold one address. The narrow read cannot pick one to check the password against, so
    // the answer is the same refusal a collision gets on the ordinary path - never a 409 naming a
    // record, which would say the address is real and its record is broken.
    const logged = jest.spyOn(console, "error").mockImplementation(() => {});
    db.sellers.findMany
      .mockRejectedValueOnce(unreadable())
      .mockResolvedValueOnce([sellerRow, { ...sellerRow, id: "seller-2" }]);
    compare.mockResolvedValue(false);

    const collision = await run("seller@example.test", "Correct1!");

    expect(statusOf(collision.next)).toBe(401);
    expect(collision.res.status).not.toHaveBeenCalledWith(409);
    // The log line is what this branch alone does: without it the collision falls through to the
    // no-row branch and answers the same 401, so the status alone cannot tell the two apart - and
    // a case that cannot tell them apart cannot keep either from being deleted.
    expect(logged.mock.calls.map((call) => String(call[0])).join("\n")).toMatch(
      /2 seller rows match one address \(ids: seller-1, seller-2\); refusing to sign in/,
    );
    logged.mockRestore();
  });

  it("answers a wrong password on that row the ordinary way", async () => {
    // Answering the named refusal from the read alone would tell an unauthenticated caller that
    // this address has a seller row, which is the oracle the rest of this file exists to deny.
    db.sellers.findMany.mockRejectedValueOnce(unreadable()).mockResolvedValueOnce([sellerRow]);
    compare.mockResolvedValue(false);

    const { res, next } = await run("seller@example.test", "wrong");

    expect(res.status).not.toHaveBeenCalledWith(409);
    expect(next).toHaveBeenCalledTimes(1);
    expect(String((next.mock.calls[0][0] as any)?.message ?? "")).toMatch(/Invalid email or password/i);
  });

  it("does not claim the verification record is at fault when another enum is", async () => {
    // The same exception class covers every unreadable enum in the row. Telling a seller their
    // verification record needs correcting when the value that cannot be read is a different
    // column is a false statement to them and a wrong instruction to support, so only the message
    // that names VerificationStatus takes the new path - and the narrow read here succeeds, which
    // is what makes the difference observable.
    const otherEnum: any = new Error("Value Escalated not found in enum BlogStatus");
    otherEnum.name = "PrismaClientUnknownRequestError";
    // The first read fails, the narrow one would succeed: that is what makes the difference
    // observable, because a widened catch would go on to refuse by name instead of rethrowing.
    let calls = 0;
    db.sellers.findMany.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw otherEnum;
      return [sellerRow];
    });
    compare.mockResolvedValue(true);

    const { res, next } = await run("seller@example.test", "Correct1!");

    expect(res.status).not.toHaveBeenCalledWith(409);
    expect(next).toHaveBeenCalledWith(otherEnum);
    // Reset here rather than leaving an implementation that would answer the next case.
    db.sellers.findMany.mockReset();
  });

  it("does not claim the verification record is at fault for an enum name that only starts with it", async () => {
    // Unanchored, the recogniser matched VerificationStatusV2, so a schema that gained a second enum
    // would tell every seller with an unreadable value in it that their verification record needs
    // correcting. The narrow read succeeds here, which is what makes the difference observable: a
    // widened catch would refuse by name instead of rethrowing.
    const nearMiss: any = new Error("Value 'Escalated' not found in enum 'VerificationStatusV2'");
    nearMiss.name = "PrismaClientUnknownRequestError";
    let calls = 0;
    db.sellers.findMany.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw nearMiss;
      return [sellerRow];
    });
    compare.mockResolvedValue(true);

    const { res, next } = await run("seller@example.test", "Correct1!");

    expect(res.status).not.toHaveBeenCalledWith(409);
    expect(next).toHaveBeenCalledWith(nearMiss);
    db.sellers.findMany.mockReset();
  });

  it("still refuses by name when the message names the enum but no value", async () => {
    // The log line degrades to a sentence that names no value; the refusal does not. This path was
    // unreachable for one round, while the recogniser and the extractor shared a pattern that
    // required the value, and nothing in the tree could see it: the old case only asserted the value
    // string was absent, which stays true whether the refusal fires or the 500 comes back.
    const nameless: any = new Error("Value not found in enum 'VerificationStatus'");
    nameless.name = "PrismaClientUnknownRequestError";
    let calls = 0;
    db.sellers.findMany.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw nameless;
      return [sellerRow];
    });
    compare.mockResolvedValue(true);
    const logged = jest.spyOn(console, "error").mockImplementation(() => {});

    const { res, next } = await run("seller@example.test", "Correct1!");

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    const line = logged.mock.calls.map((call) => String(call[0])).join("\n");
    expect(line).toContain("(value not named in the error)");
    logged.mockRestore();
    db.sellers.findMany.mockReset();
  });

  it("still refuses by name when the client appends what it expected", async () => {
    // The recogniser is anchored to the client's sentence but not to the end of the message, and this
    // is the case that pins the choice: a client version that appends "Expected one of [...]" must
    // still take the named refusal. Anchoring at the end would fail here in the worse direction - a
    // genuinely unreadable row answering the 500 this path replaced.
    const appended: any = new Error(
      "Value 'Escalated' not found in enum 'VerificationStatus'. Expected one of None, Pending, Approved",
    );
    appended.name = "PrismaClientUnknownRequestError";
    let calls = 0;
    db.sellers.findMany.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw appended;
      return [sellerRow];
    });
    compare.mockResolvedValue(true);
    const logged = jest.spyOn(console, "error").mockImplementation(() => {});

    const { res, next } = await run("seller@example.test", "Correct1!");

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    const line = logged.mock.calls.map((call) => String(call[0])).find((text) => /Escalated/.test(text)) ?? "";
    expect(line).toContain("(Escalated)");
    logged.mockRestore();
    db.sellers.findMany.mockReset();
  });

  it("does not claim the verification record is at fault for prose that quotes the phrase", async () => {
    // A message that merely contains "not found in enum VerificationStatus" is not the client's own
    // sentence about this enum. The recogniser asks for the `Value ...` part of that sentence as well
    // as the name, so a note or a wrapped error that quotes the phrase is left alone.
    // Outside any Prisma error on purpose: the discriminator is the error's identity, not the
    // sentence's shape, and prose cannot arrive inside a Prisma validation error.
    const prose: any = new Error(
      "The rollback note says some rows read 'not found in enum VerificationStatus' after the enum was renamed",
    );
    let calls = 0;
    db.sellers.findMany.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw prose;
      return [sellerRow];
    });
    compare.mockResolvedValue(true);

    const { res, next } = await run("seller@example.test", "Correct1!");

    expect(res.status).not.toHaveBeenCalledWith(409);
    expect(next).toHaveBeenCalledWith(prose);
    db.sellers.findMany.mockReset();
  });

  it("still lets a database fault that is not this one reach the handler", async () => {
    const outage: any = new Error("connection reset by peer");
    outage.name = "PrismaClientInitializationError";
    db.sellers.findMany.mockRejectedValue(outage);

    const { next } = await run("seller@example.test", "Correct1!");

    // The same error object, not a refusal: a database that cannot be reached must not be
    // reported to a seller as a verification-record problem.
    expect(next).toHaveBeenCalledWith(outage);
  });
});
