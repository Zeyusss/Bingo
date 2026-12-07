import prisma from "@packages/libs/prisma";

// A fresh deployment is healthy by every check the stack has - every service
// answers, the dashboard loads - and it has nobody who can sign in to it. The
// first admin is created by hand (DEPLOY.md section 2e), and until that row
// exists the dashboard answers "Invalid email or password" to the only person
// who could fix it, which reads like a typo rather than a step nobody took.
//
// So this says it once, in one line, at boot.
//
// Advisory, deliberately: it does not stop the service and does not touch a
// request. A gateway that refused to start because it found no admin would be a
// worse failure than the one being reported - a database being restored, or an
// admin created a minute after the deploy, are both states this must not block.
export const NO_ADMIN_WARNING =
  "[api-gateway] no admin account exists in this database, so nobody can open the dashboard. " +
  "That is how a fresh deployment starts, not a fault: create the first admin as DEPLOY.md section 2e describes. " +
  "This line is advisory and the gateway keeps running.";

// True when it warned, so the caller can test it without watching a log.
export const warnIfNoAdmin = async (
  log: (message: string) => void = console.warn,
): Promise<boolean> => {
  try {
    const admins = await prisma.users.count({
      // Soft-deleted rows are excluded because they cannot sign in and are
      // invisible to the staff screen. A blocked admin is counted on purpose: it
      // is still listed there, so whoever holds it can unblock it, and the state
      // this line reports is a database with no staff row at all. The same clause
      // every admin list uses (isDeleted: false), for the same reason - a
      // document missing the field does not match.
      where: { role: "admin", isDeleted: false },
    });
    if (admins > 0) return false;
    log(NO_ADMIN_WARNING);
    return true;
  } catch {
    // A database that cannot answer is already failing where it matters. This
    // check must not be the thing that reports it, and must not become a reason
    // to stop.
    return false;
  }
};
