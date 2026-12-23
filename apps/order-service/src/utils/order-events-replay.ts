// Does every order's log still say what its columns say?
//
// The order's facts live in `order_events`, append-only. The columns a screen
// reads today (`orders.status`, `orders.deliveryStatus`) are the projection of
// those rows, written by exactly one function (utils/order-events.ts). A
// projection that drifts from its log is money: `status: "Paid"` gates a seller's
// earning credit and `deliveryStatus: "Delivered"` gates the refund cap, so a row
// whose column says one thing and whose events say another pays the wrong person
// or refuses a refund that is owed.
//
// This folds each order's log with the one definition of the projection
// (packages/utils/order-state.ts, `deriveOrderStateWithDetermined`) and compares the answer
// to the columns. It is read-only and it is used twice: by the nightly job
// (jobs/order-events-replay.schedule.ts), which records the outcome where a
// person sees it, and by scripts/order-events-replay.ts, which prints it for a
// person asking about one order.
//
// Three answers, not two, and the third is why the fold reports what it decided. A column
// that disagrees with a log that named the field is a contradiction (`status`,
// `deliveryStatus`). A column that carries a value while no event in the log has ever named
// the field is `log-silent`: the log never spoke, so nothing disagrees, and the row is the
// one shape that can point at a write that recorded no event. Reading the second as the
// first, as this check did until row 2176, reports "the log says null" about a log that says
// nothing at all, and a stack full of rows written before the chain existed reads as a
// defect in the fold.
//
// What it can and cannot see: it compares the three columns the projection owns
// today (`status`, `deliveryStatus`, `refundSettledMinor`). `refundStatus` is still
// written by paths that record no event yet, so a disagreement there would be a
// finding about the missing event rather than about a drifted column, and cut 1
// does not claim it. The structural checks below cover the log itself - a hole in `seq`, a
// seq past `stateVersion`, a stateVersion with no events behind it - because a
// fold over a log with a hole in it answers confidently and wrongly.
import { deriveOrderStateWithDetermined, readOrderStateProjection } from "@packages/utils/order-state";
import { readOrderLog } from "./order-log-rows";

/**
 * The one historical shape this check tolerates, and the reason it needs no date.
 *
 * Before the order axis owned the ending, a cancellation overwrote `orders.deliveryStatus`
 * with "Cancelled" in the same update that wrote the status, so the column said where the
 * parcel got to or that the order ended, never both. The fold no longer writes that word
 * there, which leaves every row cancelled before the change holding a column the log does not
 * agree with - and a check that reported all of them would be reporting its own history.
 *
 * The tolerance is anchored on the fact the check is comparing against, not on a date:
 * `derived.wasCancelled` is true, the column reads "Cancelled", and that is a stale-but-
 * consistent value rather than a disagreement. A row whose log carries no cancellation but
 * whose column says "Cancelled" still reds, because the fold answers `wasCancelled` false -
 * that is the disagreement worth finding, and no date was ever what scoped it.
 *
 * This allowance is permanent, and that word is the point. Nothing rewrites a historically
 * cancelled order, so the rows it covers will still be there next year and the allowance is
 * not a migration shim waiting to be deleted. Nor is it a general tolerance: it names one
 * column, one value, and one cause, and any other disagreement is still a finding. If it ever
 * reads as temporary, the next person removes it and the nightly fills with findings from a
 * population that cannot be fixed; if it ever reads as general, someone widens it and a writer
 * that regresses goes unreported.
 *
 * There was a date here, and it was wrong the hour it was written: it said no writer puts that
 * word in that column after 2026-12-13T14:40Z, while the running writer still did, so every
 * order cancelled between that minute and this landing would have been reported as drift. A
 * time cutoff on a reader is a proxy for a fact about a writer, and it is wrong for exactly
 * the window between authoring and deploy. What keeps the bad write from coming back is a case
 * on the writer (tests/unit/order-events-replay-drift.spec.ts), not a constant in this file.
 * If a bound is ever wanted again it should be a deploy marker read from the deployed build.
 */

/**
 * The one line the nightly logs about a page of findings, and the counts in it.
 *
 * A contradiction is the log and the column disagreeing about what happened. The settled refund
 * column is one of the columns the projection owns now, and it used to fall through both named kinds
 * into "structural" - which in this file means a hole in `seq` or a `seq` past `stateVersion`.
 * So one drifted refund figure told an operator to go and repair a log that was fine.
 *
 * It lives here rather than in the schedule so it can be driven: importing the job starts a
 * scheduler, and a rule that decides what an operator is told should not be untestable for
 * that reason.
 *
 * It takes the page's own record rather than the findings alone, because the line has to say how
 * much of the table was looked at. A count of findings reads as the state of every order: on the
 * landing database this line named 97 findings over 60 compared orders and said nothing about the
 * other 136, so "97 order(s) do not match their log" could be read as the answer for all 196. The
 * argument is the record so that leaving the counts out is a compile error rather than a thing to
 * remember - there is no way to call this with findings that arrived without a compared count.
 */
export const summariseReplayFindings = (
  replay: ProjectionReplay,
  namedLimit = 10,
  /**
   * How many rows this page's log shows were healed: a write found the row's `stateVersion`
   * behind its log and moved it up to the log's own next number before appending. Not a
   * finding - nothing is wrong after it - but a number nobody could believe was repaired, so
   * the line says how many. Zero is the ordinary night and stays out of the sentence.
   */
): { contradicting: number; silent: number; structural: number; heals: number; summary: string } => {
  const { orders, compared, findings, heals, excludedFixtures, excludedOver } = replay;
  // A snapshot that disagrees with the log it claims to have folded is a contradiction, not a
  // structural finding: the snapshot is what a reader serves instead of folding, so the two saying
  // different things is the drift this whole check exists to find. It used to be counted with the
  // structural kinds, which meant a snapshot carrying a different figure from the log appeared in
  // the line as something other than a contradiction - and the fields the comparison names are the
  // whole of its coverage, so a field added there without this is watched and not counted.
  const contradictingKinds = new Set(["status", "deliveryStatus", "refundSettledMinor", "projection-disagrees"]);
  const contradicting = findings.filter((finding) => contradictingKinds.has(finding.kind)).length;
  const silent = findings.filter((finding) => finding.kind === "log-silent").length;
  const structural = findings.length - contradicting - silent;
  const named = findings.slice(0, namedLimit).map((finding) => `${finding.orderId}:${finding.kind}`);
  // One row can be two findings - a status and a delivery column that both disagree - so the count
  // in front of the sentence is the findings, and the rows they touch are counted apart from it.
  // Calling the findings "order(s)", as this line did, overstated the rows on the landing database
  // by 36: 97 findings over 61 orders. The two are equal only when every row carries exactly one
  // finding, which is why the case that pins this has one row and two of them.
  const ordersWithFindings = new Set(findings.map((finding) => finding.orderId)).size;
  // The rows the check could not compare at all, and why: `compared` counts the orders whose log
  // folded to a state, so what is left are rows with no event to fold - written before the chain
  // existed, or moved without recording one. They are not clean, they are unexamined, and the line
  // says so before it lists the ones that are not.
  const withoutEvents = orders - compared;
  // The heal is not a finding: nothing is wrong with the row after it. It is a number nobody
  // could believe that was repaired, so the line says how many, and says nothing on the
  // ordinary night when the count is zero.
  const healed = heals > 0 ? `; ${heals} log(s) healed to their version` : "";
  // Rows left out because their sessionId is not a bare UUID - the shape the checkout mints, and
  // the whole of what this test establishes (see PRODUCT_SESSION_ID). The sentence states the test
  // and stops there: it cannot say who wrote the row, because a row written by a path that does not
  // mint a UUID looks exactly like a fixture to it, so a sentence naming the minting would be
  // deciding between the two on evidence that cannot separate them. The reason the shape is the
  // rule, and what it cannot tell you, are in that comment rather than in the line a person reads.
  // Said out loud, because a filtered baseline that does not name its filter reads as a clean one.
  // The window is named when the count is the page's, not the table's: "N left out" over a bounded
  // read is a statement about the first N rows, and saying so is what makes it true.
  const excluded =
    excludedFixtures > 0
      ? `; ${excludedFixtures}${excludedOver === "page" ? ` of the first ${orders + excludedFixtures} read` : ""} order(s) not compared: their session id is not a bare UUID`
      : "";
  const summary =
    `${findings.length} finding(s) across ${ordersWithFindings} order(s): ${contradicting} where the log contradicts the row, ` +
    `${silent} where the log never named the column, ${structural} structural. ${compared} of ${orders} order(s) ` +
    `compared, ${withoutEvents} carry no events and were not compared${excluded} - ${named.join(", ")}${
      findings.length > namedLimit ? `, and ${findings.length - namedLimit} more` : ""
    }${healed}`;
  return { contradicting, silent, structural, heals, summary };
};

export type ProjectionDrift = {
  orderId: string;
  kind:
    | "status"
    | "deliveryStatus"
    | "refundSettledMinor"
    | "log-silent"
    | "seq-gap"
    | "seq-past-version"
    | "events-without-version"
    | "projection-disagrees"
    | "projection-stale";
  column?: string | null;
  derived?: string | null;
  detail: string;
  lastEvent?: { seq: number; kind: string; at: string | null; actorType: string | null } | null;
};

export type ProjectionReplay = {
  orders: number;
  /**
   * Orders left out of the comparison because their session id is not a bare UUID - the test is
   * the shape, not who minted the row (see PRODUCT_SESSION_ID). Reported, never silently dropped: a
   * baseline that excludes rows has to say how many, or the next reader cannot tell a quiet night
   * from a filtered one.
   */
  excludedFixtures: number;
  /**
   * Where the exclusion was counted, when the answer is not the obvious one.
   *
   * `page` means the count is over the first N rows a `limit` read, because the caller bounded the
   * read and the population count could not be taken. Absent means `table`: an unbounded run reads
   * the whole table, so its subtraction already is the population, and a caller that predates this
   * field said the same thing by not naming it.
   *
   * The sentence says which, because a count over a window reported as a count over the set is the
   * defect this field exists to prevent - and it is invisible from the number alone.
   */
  excludedOver?: "table" | "page";
  compared: number;
  findings: ProjectionDrift[];
  /** Log rows that say the writer moved a row's version up to its log's next number. */
  heals: number;
};

export type ReplayOptions = {
  /** Stop after this many orders. Omitted means every order. */
  limit?: number;
  /** One order, with its log. */
  orderId?: string;
};

/**
 * A fixture is not the product's row.
 *
 * Fixtures are driven, mutated and deleted by hand - so a replay that counts them reports drift
 * about an experiment rather than about the product, and its baseline moves every time another lane
 * runs. They are left out of the comparison here rather than deleted anywhere, because a lane loses
 * its fixtures mid-run if they are cleaned up, and the count travels back so the exclusion is never
 * invisible. A caller naming one order explicitly still gets that order replayed: an ask about a
 * row is an ask about that row, fixture or not.
 *
 * Which rows are fixtures is decided by inclusion rather than by a list of fixture prefixes. The
 * product's checkout mints its session id in one place - `crypto.randomUUID()` in the place-order
 * path - and writes it on the row it creates, so a product order's `sessionId` is a bare UUID. A
 * prefix list was the first version of this and it went stale twice in a day: `mizan-` caught 57 of
 * roughly 167 fixture-shaped rows in the landing database, while `sess-<label>-<epoch>` (100 of
 * them), `sess-mizan-` (10), bare UUIDs and rows with none went through as product rows. A new
 * lane's prefix would slip through the same way, silently.
 *
 * What this cannot do, stated here because it is the reason this is a stopgap rather than the fix:
 * a fixture inserted with a bare UUID is compared as a product row, and a product row written by a
 * path that does not mint a UUID would be excluded. Both need a field on the row saying so, which is
 * the version that cannot drift.
 */
const PRODUCT_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * How many orders the fixture filter would exclude from the whole table, or null when that cannot be
 * answered.
 *
 * Needed only when the caller bounded the read: `take: limit` makes the page the population, so the
 * exclusion the page yields is a fact about the first N rows while the sentence reports it as a fact
 * about the set. One `count`, which is DB-side and transfers no rows - the alternative, reading the
 * table to count it, is the cost a bounded pass exists to avoid.
 *
 * Null rather than zero on a failure: the caller then says the count is over the page, which is true,
 * instead of printing a number it did not get. `$not` on a missing field matches in Mongo, so a row
 * with no `sessionId` at all counts as excluded here exactly as the in-memory filter excludes it.
 */
const countExcludedOverTable = async (db: any): Promise<number | null> => {
  try {
    const counted = await db.orders.count({
      where: { NOT: { sessionId: { matches: PRODUCT_SESSION_ID.source } } },
    });
    return Number.isFinite(Number(counted)) ? Number(counted) : null;
  } catch {
    return null;
  }
};

export const findProjectionDrift = async (db: any, options: ReplayOptions = {}): Promise<ProjectionReplay> => {
  const read: any[] = await db.orders.findMany({
    where: options.orderId ? { id: options.orderId } : {},
    select: {
      id: true,
      sessionId: true,
      status: true,
      deliveryStatus: true,
      stateVersion: true,
      lastEventAt: true,
      stateProjection: true,
      // The settled refund figure: money that actually went back, which is the only refund
      // column the fold's `refundedMinor` can be compared against (see the note on the
      // comparison below for why the column of that name is not this one).
      refundSettledMinor: true,
    },
    orderBy: { id: "asc" },
    ...(options.limit ? { take: options.limit } : {}),
  });

  const orders = options.orderId
    ? read
    : read.filter((order) => PRODUCT_SESSION_ID.test(String(order.sessionId ?? "")));
  // A limit bounds the READ, so the page's own subtraction is a fact about the first N rows. Counted
  // over the table when a limit was given, and said to be the page's when that count is unavailable.
  const pageExcluded = read.length - orders.length;
  let excludedFixtures = pageExcluded;
  let excludedOver: "table" | "page" = "table";
  if (!options.orderId && options.limit) {
    const overTable = await countExcludedOverTable(db);
    if (overTable === null) excludedOver = "page";
    else excludedFixtures = overTable;
  }

  if (orders.length === 0) {
    return { orders: 0, compared: 0, findings: [], heals: 0, excludedFixtures, excludedOver };
  }

  // One read for the whole page, then grouped in memory: a per-order query turns a
  // replay of a large table into a round trip per row, which is how a nightly check
  // becomes the thing that times out instead of the thing that finds drift.
  // Both id types in one read (see order-log-rows.ts). The replay compares a row against its
  // whole log, and a log read from one type reports drift about a row that has none.
  const events: any[] = await readOrderLog(db, orders.map((order) => order.id));

  const byOrder = new Map<string, any[]>();
  for (const event of events) {
    const list = byOrder.get(event.orderId) ?? [];
    list.push(event);
    byOrder.set(event.orderId, list);
  }

  const findings: ProjectionDrift[] = [];
  // The heals this page's logs carry. Counted from the events already read, so the line can
  // say how many rows were repaired without a second query.
  const heals = events.filter((event: any) => String(event.kind) === "log_seq_healed").length;
  let compared = 0;

  for (const order of orders) {
    const log = byOrder.get(order.id) ?? [];
    // The fold, plus which fields it actually decided. A state alone cannot tell a column
    // that disagrees with the log from a column the log has never mentioned: both arrive as
    // a null on one side, and the two are different findings.
    const folded = deriveOrderStateWithDetermined(log as any);
    const derived = folded ? folded.state : null;
    const newest = log.length ? log[log.length - 1] : null;
    const lastEvent = newest
      ? {
          seq: Number(newest.seq),
          kind: String(newest.kind),
          at: newest.at ? new Date(newest.at).toISOString() : null,
          actorType: newest.actorType ?? null,
        }
      : null;

    // The columns the projection owns. An order with no events at all is not a
    // disagreement: rows written before the chain existed have no log, and
    // `stateVersion: 0` is exactly how they say so.
    if (derived) {
      compared += 1;
      for (const field of ["status", "deliveryStatus"] as const) {
        const column = order[field] ?? null;
        const fromLog = derived[field] ?? null;
        if (column === fromLog) continue;
        // A column that carries a value while no event in this order's log has ever named
        // the field is not a disagreement: the log never spoke. Reported as its own kind,
        // because it is the one shape that can point at a write that recorded no event - a
        // row seeded straight into the collection, or a path that moved the column without
        // the chain. Calling it a contradiction, as this check did, asserts that the log
        // says something it does not say, and reads as a defect in the fold.
        if (column !== null && folded?.determined[field] !== true) {
          findings.push({
            orderId: order.id,
            kind: "log-silent",
            column,
            derived: null,
            detail: `orders.${field} is ${JSON.stringify(column)} and no event in this order's log has ever named its ${field}`,
            lastEvent,
          });
          continue;
        }
        // The one historical shape this check tolerates: the log ends the order and the column
        // still carries the word a cancellation used to write there. Anchored on the fold's own
        // fact rather than on when the write stopped - see the note above.
        if (field === "deliveryStatus" && derived.wasCancelled && column === "Cancelled") continue;
        findings.push({
          orderId: order.id,
          kind: field,
          column,
          derived: fromLog,
          detail: `orders.${field} is ${JSON.stringify(column)} and the log says ${JSON.stringify(fromLog)}`,
          lastEvent,
        });
      }

      // The settled refund figure, compared against the fold - and it is the SETTLED column,
      // not the one called `refundedMinor`, which is the whole point of this block.
      //
      // `orders.refundedMinor` carries two facts under one name. On the provider paths it is
      // money that went back; on every manual path it is the amount a commitment reserved, and
      // the codebase says so where it writes it (order-status.ts:242-250: "refundRecord writes
      // the WHOLE order total into refundedMinor the moment a refund is committed... because
      // the column is also the reservation a later case decision is capped against"; and
      // :362-368, "a case decision records its reservation, not money that went back"). The
      // fold's `refundedMinor` is the first kind only - it sums `refund_settled` amounts - so
      // comparing the column against the fold compared committed against settled and reported
      // the reservation model as drift. Measured on the cancel path (orders.ts:7718-7760), a
      // buyer cancelling a paid cash order writes the whole total there as a commitment with
      // `refundOwedMinor` carrying the debt, and its log says nothing about a refund.
      //
      // `orders.refundSettledMinor` is the column that means one thing - money that moved - so
      // it is the pair that can be compared: settled against the fold's settled sum. Nothing
      // watches `refundedMinor` in this check and nothing should: a reservation's authority is
      // the writer that made it, not the log. What does watch it is `refundOwedMinor` (the cap
      // a person still has to send), `caseHandRefundPrice` and the screens that price a payout
      // - all of which read the status beside it rather than the figure alone.
      //
      // Both sides are read as numbers, and a null on either side is 0: an order with no refunds
      // reads null in the column and 0 in the fold, which is agreement. A figure the log never
      // named is log-silent, not a contradiction - the same rule the two state columns use - and
      // the mirror is closed too: a log that decided a settled figure with no column behind it.
      const settledColumnRaw = order.refundSettledMinor ?? null;
      const settledWritten = settledColumnRaw !== null;
      const settledColumn = Number(settledColumnRaw ?? 0);
      const settledFold = Number((derived as any).refundedMinor ?? 0);
      const settledNamed = folded?.determined.refundedMinor === true;
      // The row's own words for the column. `String(null)` renders an absent field as "0", so an
      // operator would read "is 0" about a row that holds nothing.
      const settledWords = settledWritten ? `is ${settledColumn}` : "is not written on this order";
      if (settledColumn !== settledFold) {
        if (settledWritten && !settledNamed) {
          findings.push({
            orderId: order.id,
            kind: "log-silent",
            column: String(settledColumn),
            derived: null,
            detail: `orders.refundSettledMinor ${settledWords} and no event in this order's log has ever named a settled refund`,
            lastEvent,
          });
        } else {
          findings.push({
            orderId: order.id,
            kind: "refundSettledMinor",
            column: settledWritten ? String(settledColumn) : null,
            derived: String(settledFold),
            detail: `orders.refundSettledMinor ${settledWords} and the log says ${settledFold} settled`,
            lastEvent,
          });
        }
      } else if (settledNamed && !settledWritten) {
        findings.push({
          orderId: order.id,
          kind: "refundSettledMinor",
          column: null,
          derived: String(settledFold),
          detail: `orders.refundSettledMinor is not written on this order and the log names ${settledFold} settled, so the projection never wrote the field the log decided`,
          lastEvent,
        });
      }

      // The snapshot the screens may read instead of folding. It is the same fold cached
      // on the row, so the log is what it must equal - this is the comparison that has to
      // exist while both a column and a log are in use, because two sources with no
      // comparison is how the drift comes back. A snapshot stamped with a version the row
      // no longer carries is not a wrong state: it is a fold taken at another position,
      // and every reader refuses it, so it is named as that rather than as drift.
      const stored = readOrderStateProjection(order.stateProjection);
      if (stored) {
        const version = Number(order.stateVersion ?? 0);
        if (stored.version !== version) {
          findings.push({
            orderId: order.id,
            kind: "projection-stale",
            column: String(version),
            derived: String(stored.version),
            detail: `the state snapshot was taken at version ${stored.version} and the row is at ${version}; readers fall back to the log`,
            lastEvent,
          });
        } else {
          for (const field of [
            "status",
            "deliveryStatus",
            "moneyState",
            "paymentTerms",
            "refundedMinor",
            // The figure a commitment states, now that the fold keeps it. A field the comparison
            // does not name is a field with no drift detection at all, which is what this list
            // exists to prevent - so a fold that stopped carrying it, or carried a different
            // figure, would be a silent disagreement between the snapshot a reader serves and the
            // log it claims to have folded.
            "committedMinor",
            "problemOpen",
            "problemResolved",
            "caseOpen",
          ] as const) {
            const fromSnapshot = (stored as any)[field] ?? null;
            const fromFold = (derived as any)[field] ?? null;
            if (fromSnapshot !== fromFold) {
              findings.push({
                orderId: order.id,
                kind: "projection-disagrees",
                column: JSON.stringify(fromSnapshot),
                derived: JSON.stringify(fromFold),
                detail: `the state snapshot says ${field} ${JSON.stringify(fromSnapshot)} and the log says ${JSON.stringify(fromFold)}`,
                lastEvent,
              });
            }
          }
        }
      }
    } else if (Number(order.stateVersion ?? 0) > 0) {
      findings.push({
        orderId: order.id,
        kind: "events-without-version",
        column: String(order.stateVersion),
        derived: null,
        detail: `stateVersion is ${order.stateVersion} but no event carries this order`,
        lastEvent: null,
      });
    }

    // The log's own shape. `seq` is the stateVersion the projection write landed
    // on, so a page of events must run 1..n with no hole, and its highest seq must
    // not be past the stateVersion the row reports - a column that moved without an
    // event leaves the version ahead of the log.
    const seqs = log.map((event) => Number(event.seq)).sort((a, b) => a - b);
    const highest = seqs.length ? seqs[seqs.length - 1] : 0;
    const version = Number(order.stateVersion ?? 0);
    if (highest > version) {
      findings.push({
        orderId: order.id,
        kind: "seq-past-version",
        column: String(version),
        derived: String(highest),
        detail: `an event carries seq ${highest} and stateVersion is ${version}`,
        lastEvent,
      });
    }
    const hole = seqs.findIndex((seq, index) => index > 0 && seq !== seqs[index - 1] + 1);
    if (hole > 0) {
      findings.push({
        orderId: order.id,
        kind: "seq-gap",
        column: null,
        derived: null,
        detail: `seq ${seqs[hole - 1]} is followed by ${seqs[hole]}; the log has a hole`,
        lastEvent,
      });
    }
  }

  return { orders: orders.length, compared, findings, heals, excludedFixtures, excludedOver };
};
