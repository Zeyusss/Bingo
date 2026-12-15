import { signAccessToken } from "../../utils/access-token";
import { omitPassword } from "../../utils/omit-password";
import { issueRefreshToken } from "../../utils/refresh-tokens";
import { AuthError, ValidationError } from "@packages/error-handler/index";
import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import bcrypt from "bcryptjs";
import { DUMMY_PASSWORD_HASH } from "../../utils/dummy-password-hash";
import { rehashPasswordOnLogin } from "../../utils/password-hash";
import { clearAccountFailures, recordAccountFailure } from "../../middleware/accountAttemptLimiter";
import { collisionIds, findByAddress, normaliseEmail } from "@packages/utils/email";
import {
  clearAuthCookies,
  setAccessCookie,
  setRefreshCookie,
} from "../../utils/cookies/setCookie";

// login admin
export const loginAdmin = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return next(new ValidationError("Email and password are required"));
    }

    // The row is written lowercased (scripts/lib/create-admin.js normalises before it inserts),
    // so the lookup has to normalise too or an admin cannot sign in with a capital. Same helper
    // the registration writes and the attempt counter use, so the counter and the lookup agree
    // about what one address is.
    const address = normaliseEmail(email);
    // One case-insensitive read: the spelling a locked-out person actually types is the ordinary
    // lowercase one, and the row they cannot reach is the one stored with a capital. `take: 2` is
    // deliberate - it is what makes "more than one row holds this address" a fact this code can
    // see, rather than an inference from whichever row a single-result query happened to return.
    const match = await findByAddress(
      {
        byNormalised: (value) =>
          prisma.users.findMany({
            where: { emailNormalised: value },
            take: 2,
          }),
        byStoredEmail: (forms) =>
          prisma.users.findMany({ where: { email: { in: forms } }, take: 2 }),
      },
      email,
    );
    if (match.kind === "many") {
      // Two rows for one address is the state the backfill exists to clear. Signing in on either
      // would put this person inside an account that may not be theirs, so the answer is a
      // refusal - and it is the SAME refusal a wrong password gets, at the same cost, because
      // anything that answers differently because of what the database holds is an oracle: an
      // unauthenticated caller would learn that an address has duplicate rows, pay no compare and
      // never move the attempt counter. The ids go to the log, where an operator can act on them.
      console.error(
        `loginAdmin: ${match.rows.length} user rows match one address (ids: ${collisionIds(match.rows)}); refusing to sign in`,
      );
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      await recordAccountFailure(address);
      return next(new AuthError("Invalid email or password"));
    }
    const user = match.kind === "one" ? match.row : null;

    // One message for unknown emails, non-admins and wrong passwords: each
    // different answer would reveal which emails belong to admins. The compare
    // runs even when there is no admin account to compare against, so the
    // response time does not answer that question either.
    const isMatch = await bcrypt.compare(
      password,
      user && user.role === "admin" && user.password
        ? user.password
        : DUMMY_PASSWORD_HASH,
    );
    if (!user || user.role !== "admin" || !isMatch) {
      await recordAccountFailure(address);
      return next(new AuthError("Invalid email or password"));
    }
    await clearAccountFailures(address);
    // The one moment this row is known live: converge it to the normalised form, conditional on
    // it still holding the address that matched, so a concurrent change is not overwritten.
    if (match.kind === "one" && match.stored !== match.normalised) {
      try {
        await prisma.users.updateMany({
          where: { id: match.row.id, email: match.stored },
          // Both forms in one write: the address as stored, and the value every lookup asks for.
          data: { email: match.normalised, emailNormalised: match.normalised },
        });
      } catch (error: any) {
        // Best effort, and it must never fail the login: a second row already holding the
        // normalised form (P2002) is a collision to report, not a reason to refuse someone whose
        // password was right.
        console.error(
          `loginAdmin: could not converge user ${match.row.id} to the normalised address (${String(error?.code ?? error)}); the login continues`,
        );
      }
    }
    // Only someone who proved the password hears the account is restricted.
    if (user.isBlocked || user.isDeleted) {
      return res.status(403).json({
        message:
          "Your account is currently restricted. Please contact support or the site administration for assistance.",
        restricted: true,
      });
    }

    // A hash written at another cost keeps this login's timing different from a
    // miss, so it is rewritten at the shared one now, after the restriction
    // check: an account that is not being let in has nothing written for it. The
    // write is conditional on the row still holding the hash this login verified,
    // so a password change that landed in between is not undone by the old one.
    const storedHash = user.password;
    if (storedHash) {
      await rehashPasswordOnLogin(storedHash, password, (hashed) =>
        prisma.users.updateMany({
          where: { id: user.id, password: storedHash },
          data: { password: hashed },
        }),
      );
    }

    clearAuthCookies(res);

    const accessToken = signAccessToken(user.id, "admin", (user as any).tokenVersion);
    const refreshToken = await issueRefreshToken(user.id, "admin", (user as any).tokenVersion);
    setRefreshCookie(res, "admin", refreshToken);
    setAccessCookie(res, "admin", accessToken);

    res.status(200).json({
      message: "Login successful!",
      user: { id: user.id, email: user.email, name: user.name },
    });
  } catch (error) {
    return next(error);
  }
};

export const getLoggedInAdmin = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const user = req.user;
    if (!user || user.role !== "admin") {
      return res.status(401).json({ message: "Not authenticated as admin" });
    }
    res.status(200).json({
      success: true,
      user: omitPassword(user),
    });
  } catch (error) {
    return next(error);
  }
};
