// The database prerequisites this service refuses to start without, checked as one set.
//
// Every check in here is independent: each reads one collection's indexes and answers about its
// own key, so none of them needs another to have run first. What they are not is independent in
// the way a person provisioning an environment experiences them - run one after another with the
// first failure thrown, a fresh database costs one failed boot per missing index, and the person
// learns the set by restarting. Measured on a clean database on 18 Dec: three refusals, four
// scripts, and the service only came up once all four had run.
//
// The failure that matters is not the restarts. It is the boot that happens to succeed before a
// later check runs, leaving a service up on a database missing the index that check was about -
// which is the shape of the last one to be added and the easiest to leave out.
//
// So they run as a list: every probe is evaluated, the successes are logged as they always were,
// and the refusals are collected and thrown once. Each refusal keeps its own sentence, which is
// where the script that creates that index is named - this file adds the count and the fact that
// the rest were checked too, and nothing else.
//
// A list is not a queue. Every check starts before any of them is awaited, so a database that
// cannot be reached rather than merely unindexed costs the driver's connect timeout once instead
// of once per probe: the attempts overlap, and the boot refuses in the time one attempt takes.
// Measured before this: ten probes against a port with nothing listening took ten connect timeouts
// in a row, at the moment a person is restarting a service against a database they already know is
// down. The reporting is still in declaration order - `allSettled` settles in its own order, and
// the numbering a person reads has to be the list's, not the network's.
//
// Nothing here creates an index. Creating a unique index over existing duplicates fails to build,
// and that is the case where a person should be deciding rather than a service deciding at boot;
// a create that skipped on failure would leave a database that starts and is missing a guard
// while saying nothing.

/**
 * A prerequisite that is not what it must be: the collection was read, and the guard this boot
 * needs is absent or the wrong shape.
 *
 * This is the only failure the gather reports as a missing prerequisite. Anything else a probe
 * throws - a collection it could not list, a connection refused, a seed it refused - is not a
 * missing index, and is rethrown unchanged. Measured before this existed: a probe throwing
 * "connect ECONNREFUSED 127.0.0.1:27017" among two that passed produced "1 of 3 database
 * prerequisites are missing ... Each line names the script or deploy step for the index it is
 * about", which sends a person to run an index script over a database they cannot reach.
 */
export class IndexPrerequisiteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IndexPrerequisiteError";
  }
}

export type IndexProbe = {
  /** What the probe guarantees, in the words the refusal should use. */
  what: string;
  /**
   * Reads the database and answers the line to log. It must not write: a boot that is going to
   * refuse must not have changed anything first, so the checks run before any write below.
   * Throws `IndexPrerequisiteError` when the guard is absent or wrong; anything else it throws is
   * a failure to check, and stops the boot with that error rather than as a missing index.
   */
  check: () => Promise<string>;
  /**
   * Runs only after every check has passed. The one probe that also writes uses it - the
   * order-number check seeds or raises the counter - so a refusal never leaves a seed behind that
   * the boot before this gather would not have written. Its failure is its own refusal, not a
   * missing prerequisite, and it is rethrown as it is.
   */
  apply?: () => Promise<string>;
};

export const requireIndexesAtBoot = async (
  probes: IndexProbe[],
  log: (line: string) => void,
): Promise<void> => {
  // Started together, awaited once. `allSettled` rather than `all`: a missing index is a refusal
  // this boot has to collect from every probe, and `all` rejects on the first one that answers and
  // leaves the rest unread - which is the shape this file exists to remove.
  const settled = await Promise.allSettled(probes.map((probe) => probe.check()));

  const failures: string[] = [];
  for (const [index, probe] of probes.entries()) {
    const outcome = settled[index];
    if (outcome.status === "fulfilled") {
      log(outcome.value);
      continue;
    }
    // The first probe that could not check stops the boot with its own error, in declaration
    // order, so the message a person sees is still the one that says the database is unreachable
    // rather than a provisioning instruction.
    if (!(outcome.reason instanceof IndexPrerequisiteError)) throw outcome.reason;
    failures.push(`${probe.what}: ${outcome.reason.message}`);
  }
  if (failures.length === 0) {
    for (const probe of probes) {
      if (!probe.apply) continue;
      const line = await probe.apply();
      if (line) log(line);
    }
    return;
  }
  throw new Error(
    [
      `order-service refuses to start: ${failures.length} of ${probes.length} database prerequisites are missing. This boot checked all of them, so the list below is the whole set and not the first one it met.`,
      "",
      ...failures.map((failure, index) => `${index + 1}. ${failure}`),
      "",
      "Each line names the script or deploy step for the index it is about; they can be run in any order.",
    ].join("\n"),
  );
};
