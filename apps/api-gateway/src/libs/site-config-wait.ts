// How long the gateway waits for the site-config read before it opens its port
// anyway. A healthy read answers in milliseconds; this only bounds the case the
// database cannot answer, where the driver's own server-selection timeout is 30
// seconds.
export const DEFAULT_SITE_CONFIG_WAIT_MS = 5000;

// A ceiling, because this number's whole job is to stay under the driver's 30s
// timeout: an env value at or above it would put back the silent window this
// exists to remove, and a deploy would look exactly like the hang it replaced.
// Ten seconds is a third of the driver's timeout and orders of magnitude above
// any healthy read.
export const MAX_SITE_CONFIG_WAIT_MS = 10000;

// A floor, because "finite and positive" is not the same as "works". 0.5 is both,
// and setTimeout(0.5) fires at 0ms - so a fractional value reintroduces
// listen-first exactly as a typo does. A caller asking for one millisecond is
// asking for something a timer cannot deliver, so it is not rounded up: it is
// ignored. 250ms is far enough above zero that a timer actually schedules, and it
// is a number nobody types by accident.
export const MIN_SITE_CONFIG_WAIT_MS = 250;

// Parsed, not trusted, and the accepted set is closed: a whole number of
// milliseconds from the floor to the ceiling. `Number("abc")` is NaN and
// setTimeout(NaN) fires immediately; 0.5 is finite, positive and just as
// immediate; 60000 would put back the silent boot this row removes. So anything
// outside the set takes the default rather than being rounded, and a value above
// the ceiling is clamped down to it instead of being discarded, because a
// deployment that asked for longer than the ceiling still asked for a wait.
const configuredWait = Number(process.env.SITE_CONFIG_WAIT_MS);

export const SITE_CONFIG_WAIT_MS =
  Number.isInteger(configuredWait) && configuredWait >= MIN_SITE_CONFIG_WAIT_MS
    ? Math.min(configuredWait, MAX_SITE_CONFIG_WAIT_MS)
    : DEFAULT_SITE_CONFIG_WAIT_MS;

// Said once, at boot, in the state where nothing else is being served.
export const SITE_CONFIG_TIMEOUT_LINE =
  "[api-gateway] site config did not answer in time. Listening anyway: a gateway that opens no port because the database is unreachable is a container a health check kills and a person restarts into the same hole. " +
  "The storefront's category menu and the admin category screen stay empty until the read completes, and it keeps running in the background.";

// True when the work settled within the deadline, false when it did not. It
// answers one question - did this finish in time - and never throws: a rejected
// promise counts as settled, because a read that failed is still an answer and
// the caller has its own line for it.
export const waitForConfig = async (work: Promise<unknown>, ms: number): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true, () => true), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};
