/**
 * Closes the handles a live integration spec leaves behind, in that spec's own
 * module registry, once its last test has run.
 *
 * Why this exists. On 2026-12-08 a fully green integration run - 17 suites, 139
 * tests, 20 seconds - hung the CI job to its 40-minute timeout. The only trace was
 * "Jest did not exit one second after the test run has completed", followed by a
 * once-a-minute "Presence reaper failed: Error: Connection is closed" from an
 * interval that was only firing because something else held the loop open. The
 * something was `@packages/libs/redis`: it is a lazyConnect singleton, so the first
 * spec that drives code touching Redis (a decision claim, a badge, a presence lease)
 * opens a connection that no spec owned and nothing closed. Jest cannot exit while
 * it is open, so the suite passes, the job never finishes, and the run is cancelled
 * rather than red.
 *
 * `--forceExit` would hide that and let the next spec inherit the handle, so the
 * handle is closed here instead. This runs per test file, inside that file's own
 * module registry, so it closes that file's client and cannot touch one another
 * file is still using. A file that never opened a connection skips cleanly, and a
 * client that is already closed is left alone.
 */
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

afterAll(async () => {
  let redis;
  try {
    redis = require("@packages/libs/redis").default;
  } catch {
    redis = null;
  }
  // "wait" means lazyConnect never dialled, "end" means it is already closed: in
  // both cases there is nothing to close and a quit here would be a lie about what
  // the file did.
  if (redis && typeof redis.status === "string" && redis.status !== "wait" && redis.status !== "end") {
    // Wait for the client's own close event rather than firing and returning: the
    // shared client logs "Redis connection closed" from that listener, and a log
    // landing after jest has finished the run is a failed run with a passing suite
    // in it. Bounded, because a client that never emits must not hang the run.
    const closed = new Promise((resolve) => {
      redis.once?.("close", resolve);
    });
    try {
      await redis.quit?.();
    } catch {
      try {
        redis.disconnect?.();
      } catch {}
    }
    await Promise.race([closed, wait(2000)]);
  }

  let prisma;
  try {
    prisma = require("@packages/libs/prisma").default;
  } catch {
    prisma = null;
  }
  try {
    await prisma?.$disconnect?.();
  } catch {}
});
