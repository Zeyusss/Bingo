// The guard's own case: it reds on a standing answer, and it reaches the members it is asked to
// reach.
//
// The instrument was proved by hand six times while the rollout ran - arm a watched member in one
// case, watch the next one fail, remove the probe - and every one of those proofs was removed with
// the probe. A probe proves the guard worked at that head. This case proves it still works: the
// first version of this helper walked one level and passed while watching nothing, and nothing in
// the tree would have red for that.
//
// What this does NOT establish: that the guard reds on everything that can leak. A `...Once` answer
// is queued beside the base implementation, the guard compares the base implementation, and a case
// cannot prove a red on a queue the guard cannot see. That limit is documented in the helper's
// header with the probe that measured it, and it stays there rather than being asserted here.
//
// The guard installs its own `beforeEach`, so the case below captures that hook instead of relying
// on jest to run it: the hook is driven twice, once to take the baseline and once as the case that
// follows one that armed a member.

import { guardSharedDouble } from "../helpers/shared-double-guard";

// A double in the shape the rollout meets: members one and two levels down from the object it is
// given, created once and never re-installed.
const makeDouble = () => ({
  orders: { findMany: jest.fn(), updateMany: jest.fn() },
  order_events: { create: jest.fn() },
  // The arrangement `case-decision` uses: the transaction handle hangs off the client rather than
  // being built for the callback, so the member sits two levels down and one call reaches it.
  __tx: { order_events: { create: jest.fn() } },
});

type Hook = () => void;

const capture = (
  label: string,
  double: Record<string, any>,
  watched: string[],
  options?: { expectNone?: boolean },
): Hook[] => {
  const hooks: Hook[] = [];
  const real = (globalThis as any).beforeEach;
  (globalThis as any).beforeEach = (fn: Hook) => {
    hooks.push(fn);
  };
  try {
    guardSharedDouble(label, double, watched, options);
  } finally {
    (globalThis as any).beforeEach = real;
  }
  return hooks;
};

describe("guardSharedDouble", () => {
  it("reds the case that follows one which left a standing answer on a watched member", () => {
    const double = makeDouble();
    const [hook] = capture("spec double", double, ["orders.findMany"]);

    // The first case starts here, on the state the file installed.
    hook();
    // A case arms the read and walks away without putting it back, which is the defect.
    (double.orders.findMany as jest.Mock).mockResolvedValue([{ id: "inherited" }]);

    // The next case starts on it, and that is the red.
    expect(() => hook()).toThrow(/a case started on an answer installed by an earlier case/);
    // The failure names the member, so the file's owner does not have to find it.
    expect(() => hook()).toThrow(/orders\.findMany/);
    // And it shows the implementation it inherited, so the standing answer is findable from the
    // failure without the file's owner reading the case above it.
    expect(() => hook()).toThrow(/Promise\.resolve/);
  });

  it("reaches a member two levels down, which is where the one-level walk passed watching nothing", () => {
    const double = makeDouble();
    const [hook] = capture("spec double", double, ["__tx.order_events.create"]);

    hook();
    (double.__tx.order_events.create as jest.Mock).mockResolvedValue({ id: "event-1" });

    expect(() => hook()).toThrow(/__tx\.order_events\.create/);
  });

  it("leaves a member it was not asked to watch alone", () => {
    const double = makeDouble();
    const [hook] = capture("spec double", double, ["orders.findMany"]);

    hook();
    (double.orders.updateMany as jest.Mock).mockResolvedValue({ count: 9 });

    // Unwatched, so this is not the guard's business; the case runs.
    expect(() => hook()).not.toThrow();
  });

  it("terminates on a double that points at itself, and still watches the member past the cycle", () => {
    const double: Record<string, any> = { leaf: jest.fn() };
    double.self = double;

    const [hook] = capture("cyclic double", double, ["leaf"]);
    hook();
    (double.leaf as jest.Mock).mockResolvedValue("inherited");

    expect(() => hook()).toThrow(/leaf/);
  });

  it("throws at wiring time when a watched key names no member", () => {
    const double = makeDouble();

    expect(() => guardSharedDouble("spec double", double, ["orders.nope"])).toThrow(
      /members this double does not have: orders\.nope/,
    );
  });

  it("throws at wiring time when it is given nothing to watch, unless the file says it has none", () => {
    const double = makeDouble();

    expect(() => guardSharedDouble("spec double", double, [])).toThrow(/no members to watch/);
    expect(() => capture("spec double", double, [], { expectNone: true })).not.toThrow();
  });
});
