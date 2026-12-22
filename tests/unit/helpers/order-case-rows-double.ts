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

/**
 * A double for the waiting-case read: it applies the match, the limit and the projection the
 * reader sends, and refuses a pipeline it does not recognise.
 *
 * The read is the one whose zero is a permission - the seller-answer route records an answer
 * when nothing is waiting - so the double has to be able to fail on each condition the reader
 * could drop: a row on another shop, a row at another status, a row carrying a decision stamp,
 * and the two arms of a stamp that is null versus absent. It answers ids in the projected
 * shape (`{ _id: { $oid } }`) rather than whole rows, because a reader that widened the
 * projection would be answered by nothing here.
 *
 * `rows` may be a getter, for a spec whose store is reassigned between cases.
 */
export const waitingCasesAggregateRaw = (
  rows: CaseRowFixture[] | (() => CaseRowFixture[]),
  options: { answer?: () => unknown; ignoreLimit?: boolean } = {},
) =>
  jest.fn(async (args: { pipeline?: unknown[] }) => {
    const pipeline = args?.pipeline;
    if (!Array.isArray(pipeline) || pipeline.length !== 4) {
      throw new Error(
        `order_cases.aggregateRaw double: expected a four-stage waiting read, got ${JSON.stringify(pipeline)}`,
      );
    }
    const [match, sort, limit, project] = pipeline as any[];
    if (!match?.$match || !sort?.$sort || typeof limit?.$limit !== "number" || !project?.$project) {
      throw new Error(`order_cases.aggregateRaw double: unexpected pipeline ${JSON.stringify(pipeline)}`);
    }
    if (JSON.stringify(project.$project) !== JSON.stringify({ _id: 1 })) {
      throw new Error(
        `order_cases.aggregateRaw double: the projection is not the id-only one this read asks for: ${JSON.stringify(project.$project)}`,
      );
    }
    // `answer` is a function so a case can return the shapes a reply must not have - a null, an
    // undefined, a non-list - rather than only the ones a value can spell.
    if (options.answer) return options.answer();
    const m = match.$match;
    const arms = (condition: any, field: string) => {
      const inList = condition?.$in;
      if (!Array.isArray(inList)) {
        throw new Error(
          `order_cases.aggregateRaw double: ${field} is not the both-types match: ${JSON.stringify(condition)}`,
        );
      }
      return inList.map((value: any) =>
        value && typeof value === "object" && "$oid" in value
          ? { oid: String(value.$oid) }
          : { plain: String(value) },
      );
    };
    const orderArms = arms(m.orderId, "orderId");
    const shopArms = arms(m.shopId, "shopId");
    // The arms stay apart, as in the reader: a row whose column holds a plain string matches
    // only the string arm, so a reader that spelled only `{ $oid }` finds none of these rows.
    const hit = (row: CaseRowFixture, list: { oid?: string; plain?: string }[], field: "orderId" | "shopId") => {
      const value = row[field];
      const oid = value && typeof value === "object" && "$oid" in value ? String((value as { $oid: string }).$oid) : null;
      return list.some((arm) => (oid !== null ? arm.oid === oid : arm.plain === String(value)));
    };
    const source = typeof rows === "function" ? rows() : rows;
    const waiting = source.filter(
      (row) =>
        hit(row, orderArms, "orderId") &&
        hit(row, shopArms, "shopId") &&
        (m.status === undefined || row.status === m.status) &&
        (m.decidedAt === null ? row.decidedAt === null || row.decidedAt === undefined : true),
    );
    const answered = options.ignoreLimit ? waiting : waiting.slice(0, limit.$limit);
    return answered.map((row) => ({ _id: { $oid: row.id } }));
  });

export type OrderItemRowFixture = { id: string; productId: string; quantity: number; price: number };

/**
 * A double for `order_items.aggregateRaw` that models the pipeline `readOrderItemsEitherType`
 * sends.
 *
 * The same doctrine as the case double above: it reads the `$match`, refuses a pipeline it does
 * not recognise, keeps the two arms apart, and answers in the encoding the database uses
 * (`{ $oid }` for ids, `{ $numberInt }`/`{ $numberDouble }` for the figures) so the decoder is
 * exercised on every use rather than bypassed. A double that answered every query would let a
 * reader that spelled only the ObjectId arm stay green, which is the defect this reader exists
 * to remove.
 *
 * `orderId` is the id the reader is asked about, in whichever form the fixture row holds: a plain
 * string models the row a script wrote, `{ $oid }` the row the app writes.
 */
export const orderItemRowsAggregateRaw = (input: {
  orderId: string | { $oid: string };
  rows: OrderItemRowFixture[] | (() => OrderItemRowFixture[]);
}) =>
  jest.fn(async (args: { pipeline?: unknown[] }) => {
    const pipeline = args?.pipeline;
    if (!Array.isArray(pipeline) || pipeline.length !== 2) {
      throw new Error(
        `order_items.aggregateRaw double: expected a two-stage read, got ${JSON.stringify(pipeline)}`,
      );
    }
    const [match, project] = pipeline as any[];
    const inList = match?.$match?.orderId?.$in;
    if (!Array.isArray(inList)) {
      throw new Error(
        `order_items.aggregateRaw double: the first stage is not the both-types orderId match: ${JSON.stringify(match)}`,
      );
    }
    if (JSON.stringify(project?.$project) !== JSON.stringify({ _id: 1, productId: 1, quantity: 1, price: 1 })) {
      throw new Error(
        `order_items.aggregateRaw double: the projection is not the four figures the decision prices from: ${JSON.stringify(project?.$project)}`,
      );
    }
    const arms = inList.map((value: any) =>
      value && typeof value === "object" && "$oid" in value ? { oid: String(value.$oid) } : { plain: String(value) },
    );
    const rowOid =
      input.orderId && typeof input.orderId === "object" && "$oid" in input.orderId
        ? String((input.orderId as { $oid: string }).$oid)
        : null;
    const matches = arms.some((arm: any) =>
      rowOid !== null ? arm.oid === rowOid : arm.plain === String(input.orderId),
    );
    if (!matches) return [];
    const source = typeof input.rows === "function" ? input.rows() : input.rows;
    return source.map((row) => ({
      _id: { $oid: row.id },
      productId: { $oid: row.productId },
      quantity: { $numberInt: String(row.quantity) },
      price: { $numberDouble: String(row.price) },
    }));
  });
