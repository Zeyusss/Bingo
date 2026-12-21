// A shared double's members are put back the way the file's own `beforeEach` left them.
//
// `jest.clearAllMocks()` clears calls and not implementations, so a case that installs an answer
// with `mockResolvedValue` or `mockImplementation` leaves it installed for every case after it.
// That is how one lane's cut carried a single `aggregateRaw` answer into seven later cases, two
// guard cases and five payout cases among them: each of them asked a log it never wrote and got a
// refund_settled row with `full: true`. Nothing in the file would notice, because a standing answer
// is indistinguishable from an intended one.
//
// So this is the instrument rather than the convention: the watched members are snapshotted after
// the file's own `beforeEach` has run, and a later case that starts on anything but that baseline
// fails, naming the member and the answer it inherited. Re-installing a member in a `beforeEach` is
// fine - the snapshot is taken after those hooks - and that is why only the members a file never
// re-installs are watched.
//
// WHAT IT DOES NOT SEE, measured rather than assumed: `mockResolvedValueOnce` and its siblings
// QUEUE an answer beside the base implementation instead of replacing it, and this guard compares
// the base implementation. A case that arms a member with `...Once` and walks away hands the queued
// value to the next case that calls it, and nothing here fires. The discipline for a member armed
// that way is a reset in the file's own `beforeEach` - `case-decision.spec.ts` does it for
// `order_cases.aggregateRaw` - and a file relying on that is relying on the file, not on this.
//
// Call it at module scope *after* the file's own `beforeEach`, so its hooks run after that
// install. `order_cases.aggregateRaw` in `case-decision.spec.ts` is the shape to copy: re-installed
// by the same `beforeEach` that clears the calls, which is why it never leaked.

type Member = { key: string; fn: jest.Mock };

const membersOf = (double: Record<string, any>): Member[] => {
  const out: Member[] = [];
  const seen = new Set<object>();
  const walk = (prefix: string, value: Record<string, any>) => {
    if (seen.has(value)) return;
    seen.add(value);
    for (const [member, candidate] of Object.entries(value)) {
      if (typeof candidate === "function" && typeof (candidate as any).mockImplementation === "function") {
        out.push({ key: `${prefix}${member}`, fn: candidate as jest.Mock });
        continue;
      }
      // Depth-agnostic on purpose: `prisma.__tx.order_events.findMany` is two levels down, and a
      // fixed depth silently watches nothing one level deeper - which is a guard that passes
      // while guarding nothing, the failure this file exists to prevent. Cycles are cut by the
      // seen-set, so a double that points at itself terminates.
      if (candidate && typeof candidate === "object") walk(`${prefix}${member}.`, candidate as any);
    }
  };
  walk("", double);
  return out;
};

/**
 * Fail when a case starts on an answer the file's own hooks did not install.
 *
 * Only the members named in `watched` are compared, and they are the ones the file never
 * re-installs - the census's "installed once" set. A member the file's `beforeEach` puts back
 * cannot leak, so watching it would only produce reds for cases doing the right thing. The
 * baseline is the state the first case started from; every later case that starts on anything else
 * is a case inheriting the one before it, and the failure names the member and the answer.
 */
export const guardSharedDouble = (
  label: string,
  double: Record<string, any>,
  watched: string[],
  options: { expectNone?: boolean } = {},
): void => {
  const all = membersOf(double);
  const members = all.filter((member) => watched.includes(member.key));

  // A guard that is present and watching nothing is the failure, not the absence of the guard.
  // Both of these throw at wiring time rather than at the end of a green run, so a wrong watched
  // set is a red on the first case instead of a file that looks guarded for months.
  if (watched.length === 0 && !options.expectNone) {
    throw new Error(
      `${label}: guardSharedDouble was given no members to watch. Pass the members this file installs once and never re-installs, or pass { expectNone: true } to say the file has none.`,
    );
  }
  const unknown = watched.filter((key) => !all.some((member) => member.key === key));
  if (unknown.length > 0) {
    throw new Error(
      `${label}: guardSharedDouble was given members this double does not have: ${unknown.join(", ")}. A watched key that names nothing guards nothing.`,
    );
  }
  let baseline: Map<string, unknown> | null = null;

  beforeEach(() => {
    // Registered after the file's own hooks, so this is the state a case actually starts from.
    const now = new Map(members.map((member) => [member.key, member.fn.getMockImplementation()]));
    if (!baseline) {
      baseline = now;
      return;
    }
    const drifted = members.filter((member) => now.get(member.key) !== baseline!.get(member.key));
    if (drifted.length === 0) return;
    const detail = drifted
      .map((member) => {
        const value = (now.get(member.key) as any)?.toString?.().slice(0, 140) ?? "no implementation";
        return `${member.key} = ${value}`;
      })
      .join("\n");
    throw new Error(
      `${label}: a case started on an answer installed by an earlier case, because the file never re-installs this member.\n` +
        `Install these in the file's beforeEach, or reset them with mockReset() in the case that sets them:\n${detail}`,
    );
  });
};
