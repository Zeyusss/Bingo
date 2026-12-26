// A Prisma stand-in for the seller abandonment controller.
//
// The controller now asks the database for the sums (row 296): it sends an
// aggregation pipeline through `orders.aggregateRaw` and gets the whole grouped
// result back in one answer. A fake that returns a prepared list would only test
// itself, so this evaluates the pipeline the controller actually emits against
// seeded documents - including the ObjectId shape the group key arrives in.
//
// It supports exactly the stages the controller uses and throws on anything else,
// so a pipeline that grows a stage fails loudly here instead of passing quietly.

export type FakeOrder = {
  id: string;
  shopId: string;
  status: string;
  isDeleted?: boolean;
  total?: number;
  // Row 924: the coupon the buyer had taken off the line subtotal, so `total` is
  // what they actually paid.
  discountAmount?: number;
  refundedMinor?: number | null;
  refundStatus?: string | null;
  refundUnattributedAt?: Date | null;
};

export type FakeItem = {
  // The line's own id, which the paid split is keyed on. Optional: a seed that does
  // not care about ids gets one from the fake.
  id?: string;
  orderId: string;
  productId: string;
  quantity: number;
  price: number;
};

export const state = {
  orders: [] as FakeOrder[],
  items: [] as FakeItem[],
  // Row 804: the lines a case decision refunded, and the decision events that
  // carry them. Empty means "no recorded decisions", which is the legacy read.
  cases: [] as Array<{ id: string; orderId: string }>,
  decisions: [] as Array<{ caseId: string; amountMinor: number | null; metadata?: any }>,
  products: [] as Array<{ id: string; title: string }>,
  shop: { id: "shop-1", sellerId: "seller-1" } as { id: string; sellerId: string } | null,
  // The pipelines the controller sent, in order, and how many times it asked.
  commands: [] as any[],
  aggregateRawCalled: 0,
  // The where of every orders.findMany the controller made (row 416).
  findManyWheres: [] as any[],
  // A way to answer something other than a list of rows, or to fail the way the
  // engine does.
  rawReply: null as null | ((rows: any[]) => any),
  rawThrows: null as null | Error,
};

export const reset = () => {
  state.orders = [];
  state.items = [];
  state.cases = [];
  state.decisions = [];
  state.products = [];
  state.shop = { id: "shop-1", sellerId: "seller-1" };
  state.commands = [];
  state.aggregateRawCalled = 0;
  state.findManyWheres = [];
  state.rawReply = null;
  state.rawThrows = null;
};

const resolve = (expr: any, doc: any): any => {
  if (typeof expr === "string" && expr.startsWith("$")) {
    return expr
      .slice(1)
      .split(".")
      .reduce((acc: any, key: string) => (acc == null ? undefined : acc[key]), doc);
  }
  if (expr && typeof expr === "object" && Array.isArray(expr.$multiply)) {
    return expr.$multiply.reduce(
      (product: number, part: any) => product * Number(resolve(part, doc) ?? 0),
      1,
    );
  }
  return expr;
};

const equals = (actual: any, expected: any) =>
  actual === (expected && typeof expected === "object" && "$oid" in expected ? expected.$oid : expected);

// Plain equality, plus the operators these reads actually use, and a default-deny for everything
// else: a filter this double cannot evaluate throws rather than answering "the column equals this
// object", which is false for every row and indistinguishable from a filter that matched nothing.
//
// The deny is on the operator, not on a list of names it happens to know. A list misses the next
// one: `some`, `every`, `none` and `search` are Prisma operators and none was on the first version of
// this list, so a clause using one skipped the field branch entirely and landed on equality. A
// top-level `AND` or `NOT` did the same, and six specs in this tree build AND-wheres.
//
// Which layer this models: the driver's `$match`. So a range comparison against a column that is not
// there matches nothing - `{ missing: { gte: 0 } }` is false for `{}` - and `not: null` is
// `$ne: null`, which is true only for a field that exists and holds a value, false for absent and
// false for an explicit null. That is the driver's rule and the client's rule for this one; they
// part company on `{ not: <a value> }`, which the client also refuses on an absent field. No filter
// in these specs writes that shape, and the header says which layer this is so the day one does is
// not the day the double is read as the client.
const OPERATORS = new Set(["gt", "gte", "lt", "lte", "in", "notIn", "equals", "isSet", "not"]);

const deny = (operator: string): never => {
  throw new Error(
    `fake aggregate: the filter operator "${operator}" is not implemented by this double. ` +
      "Implement it here, or the case using it is testing an empty selection rather than the filter.",
  );
};

/** A column that is not there cannot satisfy a comparison, which is the driver's rule. */
const present = (doc: any, key: string) => doc[key] !== undefined && doc[key] !== null;

export const matchesFilter = (doc: any, where: Record<string, any>): boolean => matches(doc, where);

const matches = (doc: any, where: Record<string, any>): boolean =>
  Object.entries(where).every(([key, expected]) => {
    if (key === "OR") return (expected as any[]).some((arm) => matches(doc, arm));
    if (key === "AND") return (expected as any[]).every((arm) => matches(doc, arm));
    if (key === "NOT") return !matches(doc, expected as Record<string, any>);
    if (expected && typeof expected === "object" && !("$oid" in expected)) {
      const clause = expected as Record<string, any>;
      for (const operator of Object.keys(clause)) {
        if (!OPERATORS.has(operator)) deny(operator);
      }
      if ("isSet" in clause) {
        const set = doc[key] !== undefined && doc[key] !== null;
        if (clause.isSet !== set) return false;
      }
      if ("not" in clause) {
        // `not: null` is "holds a value": absent fails it, an explicit null fails it.
        if (clause.not === null) return present(doc, key);
        return !equals(doc[key], clause.not);
      }
      if ("gt" in clause) return present(doc, key) && Number(doc[key]) > Number(clause.gt);
      if ("gte" in clause) return present(doc, key) && Number(doc[key]) >= Number(clause.gte);
      if ("lt" in clause) return present(doc, key) && Number(doc[key]) < Number(clause.lt);
      if ("lte" in clause) return present(doc, key) && Number(doc[key]) <= Number(clause.lte);
      // `in` compares each candidate the way equality does, so an id list of `{ $oid }` documents
      // matches the plain string on the row - which is the shape most where-clauses here use.
      if ("in" in clause) return (clause.in as any[]).some((one) => equals(doc[key], one));
      if ("notIn" in clause) return !(clause.notIn as any[]).some((one) => equals(doc[key], one));
      if ("equals" in clause) return equals(doc[key], clause.equals);
      return true;
    }
    return equals(doc[key], expected);
  });

const runPipeline = (pipeline: any[]): any[] => {
  // MongoDB's own documents carry `_id`; the seed carries it as `id`, which is
  // what the lookup joins on.
  let docs: any[] = state.orders.map((order) => ({ ...order, _id: order.id }));

  for (const stage of pipeline) {
    if (stage.$match) {
      docs = docs.filter((doc) => matches(doc, stage.$match));
    } else if (stage.$lookup) {
      const { from, localField, foreignField, as } = stage.$lookup;
      if (from !== "order_items") throw new Error(`fake aggregate: no collection ${from}`);
      docs = docs.map((doc) => ({
        ...doc,
        [as]: state.items.filter((item: any) => item[foreignField] === doc[localField]),
      }));
    } else if (stage.$unwind) {
      const path = String(stage.$unwind).slice(1);
      const [head, ...rest] = path.split(".");
      docs = docs.flatMap((doc) => {
        const value = [head, ...rest].reduce(
          (acc: any, key: string) => (acc == null ? undefined : acc[key]),
          doc,
        );
        return Array.isArray(value)
          ? value.map((entry) => ({ ...doc, [head]: entry }))
          : [];
      });
    } else if (stage.$group) {
      const groups = new Map<string, any>();
      for (const doc of docs) {
        const key = resolve(stage.$group._id, doc);
        const keyId = key && typeof key === "object" && "$oid" in key ? key.$oid : String(key);
        // MongoDB answers an ObjectId group key as extended JSON.
        const current = groups.get(keyId) ?? { _id: { $oid: key } };
        for (const [field, spec] of Object.entries<any>(stage.$group)) {
          if (field === "_id") continue;
          const sum = Number(resolve(spec.$sum, doc) ?? 0);
          current[field] = (current[field] ?? 0) + sum;
        }
        groups.set(keyId, current);
      }
      docs = [...groups.values()];
    } else {
      throw new Error(`fake aggregate: unsupported stage ${JSON.stringify(Object.keys(stage))}`);
    }
  }

  return docs;
};

export const fakePrisma = {
  // Declared, not defaulted: the money readers now ask the payment for an uncleared drift, and a
  // double without the member is a TypeError rather than a silent empty answer. No drift in these
  // fixtures unless a case says so.
  payment_drifts: { findMany: async () => [] },
  shops: {
    findUnique: async ({ where }: any) =>
      state.shop && state.shop.sellerId === where.sellerId ? state.shop : null,
  },
  orders: {
    count: async ({ where }: any) => state.orders.filter((order) => matches(order, where)).length,
    findMany: async ({ where }: any) => {
      state.findManyWheres.push(where);
      return state.orders.filter((order) => matches(order, where));
    },
    aggregateRaw: async ({ pipeline }: any) => {
      state.commands.push({ aggregateRaw: pipeline });
      state.aggregateRawCalled += 1;
      if (state.rawThrows) throw state.rawThrows;
      const rows = runPipeline(pipeline);
      if (state.rawReply) return state.rawReply(rows);
      return rows;
    },
  },
  order_items: {
    findMany: async ({ where }: any) =>
      state.items
        .map((item, index) => ({ ...item, id: item.id ?? `line-${index}` }))
        .filter((item) => where.orderId.in.includes(item.orderId)),
  },
  order_cases: {
    // Kept: three other suites share this fake and reach the case rows the typed way.
    findMany: async ({ where }: any) =>
      state.cases.filter((row) => where.orderId.in.includes(row.orderId)),
    // Row 804 reads the same rows through the both-types accessor now, so the double answers the
    // pipeline that accessor sends - `$match` on both arms of the order id - and returns rows in
    // the shape the engine does: `_id` as Extended JSON, the order id as the plain string. Without
    // this the abandonment controller fails on a member the schema has, which is the failure mode
    // the header of this file exists to avoid.
    aggregateRaw: async ({ pipeline }: any) => {
      const stages = pipeline as any[];
      const match = stages.find((stage) => stage.$match)?.$match;
      if (!match || !match.orderId?.$in) {
        throw new Error(`fake order_cases aggregate: unsupported pipeline ${JSON.stringify(pipeline)}`);
      }
      const arms = (match.orderId.$in as any[]).map((arm) =>
        typeof arm === "string" ? arm : (arm?.$oid ?? arm?.toString?.() ?? String(arm)),
      );
      const project = stages.find((stage) => stage.$project)?.$project;
      const unknown = stages.filter((stage) => !stage.$match && !stage.$project);
      if (unknown.length) {
        throw new Error(`fake order_cases aggregate: unsupported stage ${JSON.stringify(Object.keys(unknown[0]))}`);
      }
      return state.cases
        .filter((row) => arms.includes(row.orderId))
        .map((row) => {
          const raw = { _id: { $oid: row.id }, orderId: row.orderId };
          if (!project) return raw;
          return Object.fromEntries(
            Object.entries(project)
              .filter(([, keep]) => keep)
              .map(([field]) => [field, (raw as any)[field]]),
          );
        });
    },
  },
  case_events: {
    findMany: async ({ where }: any) =>
      state.decisions.filter(
        (row) =>
          where.caseId.in.includes(row.caseId) &&
          (where.kind?.in ?? []).includes("decision"),
      ),
  },
  products: {
    findMany: async ({ where }: any) =>
      state.products.filter((product) => where.id.in.includes(product.id)),
  },
  // No $runCommandRaw and no cursor: the controller must not go back to a command
  // it would have to drain by hand.
};
