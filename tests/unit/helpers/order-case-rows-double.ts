// A double for `order_cases.aggregateRaw` that models the pipeline the reader sends.
//
// Not a jest.fn that answers whatever it is asked: it reads the `$match`, refuses a pipeline
// it does not recognise, and returns the rows whose `orderId` is one of the two exact forms
// the reader asked for. A double that answered every query would prove nothing about the
// query - the lesson from #1705 and #1706 - and the whole point of the reader is the match.
//
// The reply is encoded the way the database encodes it (`{ $oid }` for ids, `{ $date }` for
// timestamps), so the parser is exercised on every use rather than bypassed.
export type CaseRowFixture = {
  id: string;
  /** A plain string is a row the typed filter cannot see; `{ $oid }` is a row it can. */
  orderId: string | { $oid: string };
  status?: string;
  refundStatus?: string;
  openedAt?: string | Date;
  decidedAt?: string | Date | null;
  [field: string]: unknown;
};

const encodeDate = (value: unknown) => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return { $date: date.toISOString() };
};

export const encodeCaseRow = (row: CaseRowFixture): Record<string, unknown> => {
  const encoded: Record<string, unknown> = { ...row, _id: { $oid: row.id } };
  delete encoded.id;
  if ("openedAt" in row) encoded.openedAt = encodeDate(row.openedAt);
  if ("decidedAt" in row) encoded.decidedAt = encodeDate(row.decidedAt);
  return encoded;
};

export const caseRowsAggregateRaw = (rows: CaseRowFixture[], options: { strictObjectIdRequest?: boolean } = {}) =>
  jest.fn(async (args: { pipeline?: unknown[] }) => {
    const pipeline = args?.pipeline;
    if (!Array.isArray(pipeline) || pipeline.length === 0) {
      throw new Error("order_cases.aggregateRaw double: the reader sent no pipeline");
    }
    const match = (pipeline[0] as { $match?: { orderId?: { $in?: unknown[] } } })?.$match;
    const inList = match?.orderId?.$in;
    if (!Array.isArray(inList)) {
      throw new Error(
        `order_cases.aggregateRaw double: the first stage is not the both-types orderId match: ${JSON.stringify(pipeline[0])}`
      );
    }
    // The two arms are kept apart, because keeping them apart is the whole reason the reader
    // exists: a row whose `orderId` is a plain string matches only the string arm, and a row
    // whose `orderId` is `{ $oid }` matches only the ObjectId arm. Flattening both through
    // String() would let a string row match the `{ $oid }` arm too, and then a mutation that
    // dropped the string arm would leave this double green - a double that cannot fail on the
    // thing it is named for.
    // The driver rejects a `{ $oid }` whose value is not a 24-character hex string, and the
    // read then fails rather than answering "no case" - fail-closed, but the case is
    // undecidable. Fixtures here use readable ids ("order-1"), so this is off by default and
    // switched on by the case that pins the behaviour.
    if (options.strictObjectIdRequest) {
      for (const value of inList) {
        const oid = value && typeof value === "object" && "$oid" in (value as object) ? String((value as { $oid: unknown }).$oid) : null;
        if (oid !== null && !/^[0-9a-fA-F]{24}$/.test(oid)) {
          throw new Error(`order_cases.aggregateRaw double: ${oid} is not a valid ObjectId, as the driver would refuse it`);
        }
      }
    }
    const wanted = inList.map((value) => ({
      oid: value && typeof value === "object" && "$oid" in (value as object) ? String((value as { $oid: unknown }).$oid) : null,
      plain: value && typeof value === "object" && "$oid" in (value as object) ? null : String(value),
    }));
    const rowOid = (row: CaseRowFixture) =>
      row.orderId && typeof row.orderId === "object" && "$oid" in (row.orderId as object)
        ? String((row.orderId as { $oid: unknown }).$oid)
        : null;
    const matchesArm = (row: CaseRowFixture) => {
      const oid = rowOid(row);
      return wanted.some((arm) => (oid !== null ? arm.oid === oid : arm.plain === String(row.orderId)));
    };
    return rows
      .filter(matchesArm)
      .map(encodeCaseRow)
      .sort((a, b) => String((b._id as { $oid: string }).$oid).localeCompare(String((a._id as { $oid: string }).$oid)));
  });
