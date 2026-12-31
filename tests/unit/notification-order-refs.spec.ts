// The reader behind the notification-body sweep, and the register that ratchets it.
//
// The row it belongs to is "a buyer can read out their order number", and the last place a raw
// id survives is a notification body: seventeen of them printed `${order.id}` while every screen
// printed ORD-1042. Finding them is the work, so the count is the point - a same-line grep found
// six, following one level into the read behind each body found seventeen, and reading the
// bodies built from a shorthand `message` found twenty.
//
// What these cases hold the reader to:
//
// - a body that prints the id is open, and a body that prints the number is done;
// - `orderRef(orderId)` with ONE argument is open even though the word `orderRef` appears, which
//   is how case-decision.ts printed the fragment in one branch of five and read as finished;
// - a body built from a shorthand `message` is read from the declaration nearest ABOVE the call,
//   not the first one in the file - orders.ts and case-decision.ts each declare `message` in a
//   dozen functions, and taking the first read another function's body;
// - a body composed by a helper in another file is enumerated with the helper named, because the
//   count is wrong without it;
// - the register in the tree still describes the tree: every open body is in it and every entry
//   still claims a body. That last case is what makes this a ratchet rather than a report.
const fs = require("node:fs");
const path = require("node:path");
const { scan, verify } = require("../../scripts/lib/notification-bodies");

const ROOT = path.join(__dirname, "..", "..");
const REGISTER = path.join(ROOT, "scripts", "notification-order-refs.register.json");

// One file, written as a string, so each case says what the reader is looking at.
const oneFile = (source: string) => {
  const bodies = scan(
    "/repo",
    () => source,
    () => ["/repo/apps/order-service/src/thing.ts"],
  );
  return bodies;
};

const create = (message: string) => `await prisma.notifications.create({\n  data: {\n    title: "t",\n    message: ${message},\n  },\n});\n`;

it("counts a body that prints the id as open, and says where the id comes from", () => {
  const source = [
    "const order = await prisma.orders.findUnique({ where: { id: orderId }, select: { id: true, total: true } });",
    create("`Order ${order.id} was closed.`"),
  ].join("\n");
  const [body] = oneFile(source);
  expect(body.resolved).toBe(false);
  expect(body.uses).toEqual(["order"]);
  expect(body.provenance[0].kind).toBe("prisma-read");
  // The read is named so the projection addition can be planned from the register, not guessed.
  expect(body.provenance[0].orderNumber).toBe(false);
});

it("counts a body that prints the number from the row as done, and still counts it", () => {
  // `orderReferenceOf(row)` is the row-taking form: it prints the number, and a reader that
  // only looked for the id would drop the body from the count the moment it was fixed - so the
  // number printed and the order named are two separate questions.
  const source = [
    "const order = await prisma.orders.findUnique({ where: { id: orderId }, select: { id: true, orderNumber: true } });",
    create("`Order ${orderReferenceOf(order)} was closed.`"),
  ].join("\n");
  const [body] = oneFile(source);
  expect(body.uses).toEqual(["orderReferenceOf:order"]);
  expect(body.resolved).toBe(true);
});

it("counts a body that prints the number as done", () => {
  const source = [
    "const order = await prisma.orders.findUnique({ where: { id: orderId }, include: { shop: true } });",
    create("`Order ${orderRef(order.id, order.orderNumber)} was closed.`"),
  ].join("\n");
  const [body] = oneFile(source);
  expect(body.resolved).toBe(true);
});

it("counts a row helper as done only when the read it prints from carries the number", () => {
  // The reviewer's case, and it was live: `orderReferenceOf(row)` falls back to `#` plus the
  // last six characters of the id, so deleting `orderNumber` from one select put the fragment
  // back in the sentence while every word-level check still called the body fixed.
  const withField = [
    "const order = await prisma.orders.findUnique({ where: { id: orderId }, select: { id: true, orderNumber: true } });",
    create("`Order ${orderReferenceOf(order)} was closed.`"),
  ].join("\n");
  const withoutField = [
    "const order = await prisma.orders.findUnique({ where: { id: orderId }, select: { id: true, userId: true } });",
    create("`Order ${orderReferenceOf(order)} was closed.`"),
  ].join("\n");

  expect(oneFile(withField)[0].resolved).toBe(true);
  expect(oneFile(withoutField)[0].resolved).toBe(false);
  // And the row it could not prove is reported as unknown rather than as false, so a body that
  // reads a row built somewhere else is not silently passed either.
  expect(oneFile(withoutField)[0].provenance[0].carriesNumber).toBe(false);
});

it("counts a row helper over a loop as done when the page read carries the number", () => {
  const source = [
    "const orders = await prisma.orders.findMany({ where: due, select: { id: true, orderNumber: true } });",
    "for (const order of orders) {",
    create("`Paid order ${orderReferenceOf(order)} is late.`"),
    "}",
  ].join("\n");
  expect(oneFile(source)[0].resolved).toBe(true);
});

it("counts a helper printed straight through as open, because its null becomes the fragment", () => {
  // `orderNumberOf` answers null for a row with no number. Printing it straight through is the
  // silent fallback with extra steps; branching on it is a sentence somebody wrote on purpose,
  // which is why the two are not the same answer here.
  const straight = [
    "const sentence = `Order ${orderNumberOf(row)} was closed.`;",
    create("sentence"),
  ].join("\n");
  const [body] = oneFile(straight);
  expect(body.uses).toEqual(["orderNumberOf:row"]);
  expect(body.resolved).toBe(false);
});

it("counts the branched sentence the checkout writes as done", () => {
  // shared.ts builds the placed sentence as `orderNumber ? ... : Order ID: <id>`, so the number
  // is what it prints when the row has one, and the other branch is the old sentence written out.
  const branched = [
    "const orderNumber = orderNumberOf(orders[0]);",
    "const placedSentence = orderNumber ? `Order ${orderNumber}` : `Order ID: ${orderId}`;",
    create("placedSentence"),
  ].join("\n");
  const [body] = oneFile(branched);
  expect(body.resolved).toBe(true);
});

it("counts a row built somewhere else as open, because unknown is not a pass", () => {
  // The row here comes from a call, so the reader cannot say whether it carries a number. That
  // third answer has to fail closed: a body whose read it cannot see is exactly the silent
  // fallback one step further out, and treating unknown as a pass puts the fragment back.
  const source = [
    "const order = await loadOrderForNotice(orderId);",
    create("`Order ${orderReferenceOf(order)} was closed.`"),
  ].join("\n");
  const [body] = oneFile(source);
  expect(body.provenance[0].kind).toBe("assignment");
  expect(body.provenance[0].carriesNumber).toBeNull();
  expect(body.resolved).toBe(false);
});

it("does not walk into the function above to find the row", () => {
  // Two functions in one file, and the body's `order` is a parameter of the second. Without a
  // boundary the search finds the first function's read - which carries the number - and calls
  // this body done on the strength of a different function's row.
  const source = [
    "const first = async () => {",
    "  const order = await prisma.orders.findUnique({ where: { id }, select: { id: true, orderNumber: true } });",
    "  return order;",
    "};",
    "const second = async (order: any) => {",
    create("`Order ${orderReferenceOf(order)} was closed.`"),
    "};",
  ].join("\n");
  const [body] = oneFile(source);
  expect(body.provenance[0].kind).toBe("unknown");
  expect(body.resolved).toBe(false);
});

it("counts an include read as carrying the number, even when the include has its own select", () => {
  // `include: { shop: { select: ... } }` is the usual shape here, and a plain search for
  // `select:` finds the nested one. Read that way, a full row looks like a projection that might
  // not carry the number, and a finished body is reported as open.
  const source = [
    "const order = await prisma.orders.findUnique({ where: { id: orderId }, include: { shop: { select: { sellerId: true } } } });",
    create("`Order ${orderReferenceOf(order)} was closed.`"),
  ].join("\n");
  const [body] = oneFile(source);
  expect(body.provenance[0].select).toBe(false);
  expect(body.provenance[0].carriesNumber).toBe(true);
  expect(body.resolved).toBe(true);
});

it("counts a helper's order as carrying the number when its type says so, and as open when it does not", () => {
  // A helper's row arrives as a parameter, and its type is the only thing in the file that says
  // whether the number is on it. That makes the type widening load-bearing rather than
  // decorative: drop `orderNumber` from the parameter and this body goes back to being open.
  const typed = [
    "const notifyCancellation = async (",
    "  order: { id: string; total: number; orderNumber?: string | null },",
    "  creatorId: string,",
    ") => {",
    create("`Order ${orderReferenceOf(order)} (${order.total} EGP) was cancelled.`"),
    "};",
  ].join("\n");
  const untyped = [
    "const notifyCancellation = async (",
    "  order: { id: string; total: number },",
    "  creatorId: string,",
    ") => {",
    create("`Order ${orderReferenceOf(order)} (${order.total} EGP) was cancelled.`"),
    "};",
  ].join("\n");

  const [withNumber] = oneFile(typed);
  expect(withNumber.provenance[0].kind).toBe("parameter");
  expect(withNumber.resolved).toBe(true);

  const [withoutNumber] = oneFile(untyped);
  expect(withoutNumber.provenance[0].kind).toBe("unknown");
  expect(withoutNumber.resolved).toBe(false);
});

it("follows the two consts a ternary chooses between, so a sentence fixed in both branches reads as fixed", () => {
  // `message: receiverId === order.userId ? buyerMessage : sellerMessage` is how one notice goes to
  // two readers. Reading only the value at the key saw a ternary and nothing else, so a sentence
  // whose every branch had been fixed still read as printing the id.
  const source = [
    "const order = await prisma.orders.findUnique({ where: { id: orderId }, include: { shop: true } });",
    "const buyerMessage = `Order ${orderReferenceOf(order)} was cancelled.`;",
    "const sellerMessage = `Order ${orderReferenceOf(order)} was cancelled for the buyer.`;",
    create("receiverId === order.userId ? buyerMessage : sellerMessage"),
  ].join("\n");
  const [body] = oneFile(source);
  expect(body.resolved).toBe(true);
});

it("counts a ternary as done only when every branch prints the number", () => {
  // Half a notice is not a notice. With one branch printing the number and the other printing the
  // id, the readers of the second branch get the fragment while the register calls the body done -
  // and this is the shape the delivery-dispute notice uses, so it is the one that matters.
  const mixed = [
    "const order = await prisma.orders.findUnique({ where: { id: orderId }, include: { shop: true } });",
    "const buyerMessage = `Order ${orderReferenceOf(order)} was cancelled.`;",
    "const sellerMessage = `Order ${order.id} was cancelled for the buyer.`;",
    create("isBuyer ? buyerMessage : sellerMessage"),
  ].join("\n");
  const [body] = oneFile(mixed);
  expect(body.branches).toBe(2);
  expect(body.resolved).toBe(false);
});

it("counts an inline ternary the same way, which is the older half of the same defect", () => {
  const source = [
    "const order = await prisma.orders.findUnique({ where: { id: orderId }, include: { shop: true } });",
    create("isDelivered ? `Order ${orderReferenceOf(order)} arrived.` : `Order ${order.id} is late.`"),
  ].join("\n");
  const [body] = oneFile(source);
  expect(body.resolved).toBe(false);
});

it("follows a dotted message to the const that builds it", () => {
  // `message: buyerCopy.message` - the builder's answer held in a const. Without following it the
  // body reads as printing nothing about an order at all.
  const source = [
    "const order = await prisma.orders.findUnique({ where: { id: orderId }, include: { shop: true } });",
    "const buyerCopy = buyerRefundCopy.refunded({ orderId: order.id, orderNumber: order.orderNumber, scope: \"order\" });",
    create("buyerCopy.message"),
  ].join("\n");
  const [body] = oneFile(source);
  expect(body.resolved).toBe(true);
});

it("counts the number handed to a copy builder as the number printed", () => {
  // The builder's own text is in another module, so the proof available at the call site is that
  // the number is in the argument list. Without it, the contract this cut adds would look like a
  // body that still printed the id.
  const source = [
    "const order = await prisma.orders.findUnique({ where: { id: orderId }, include: { shop: true } });",
    "const copy = buyerRefundCopy.pending({ orderId: order.id, orderNumber: order.orderNumber });",
    create("copy.message"),
  ].join("\n");
  const [body] = oneFile(source);
  expect(body.text).toContain("orderNumber: order.orderNumber");
  expect(body.resolved).toBe(true);
});

it("counts a one-argument orderRef as open, because the number is the argument it did not pass", () => {
  // The fallback is silent: orderRef(orderId) returns the six-character fragment, and nothing
  // in the type system or in a grep for the word `orderRef` says so.
  const source = [
    "const order = await prisma.orders.findUnique({ where: { id: orderId }, include: { shop: true } });",
    create("`Order ${orderRef(order.id)} was closed.`"),
  ].join("\n");
  const [body] = oneFile(source);
  expect(body.fallbacks).toEqual(["orderRef(order.id)"]);
  expect(body.resolved).toBe(false);
});

it("counts a body that is right in four branches and wrong in one as open", () => {
  // case-decision.ts: `ref` carries the number and four of five branches use it, while the
  // manual-settled branch called sellerClosedWithoutRefundMessage with the id alone. Asking
  // whether the word appears answers yes; asking about the arity answers no.
  const source = [
    "const ref = orderRef(orderCase.orderId, orderNumber);",
    "let message: string;",
    'if (a) { message = `A replacement was agreed for order ${ref}.`; }',
    "else { message = sellerClosedWithoutRefundMessage(orderCase.orderId); }",
    create("message"),
  ].join("\n");
  const [body] = oneFile(source);
  expect(body.fallbacks).toEqual(["sellerClosedWithoutRefundMessage(orderCase.orderId)"]);
  expect(body.resolved).toBe(false);
});

it("reads a shorthand message from the declaration nearest above the call, not the first in the file", () => {
  // Two functions in one file, both with `let message`. Reading the first one counts a body that
  // prints the number as open and, worse, a body that prints the id as done.
  const source = [
    "const first = () => {",
    "  let message: string;",
    "  message = `nothing about an order here`;",
    "  return message;",
    "};",
    "const second = () => {",
    "  let message: string;",
    "  message = `Order ${orderCase.orderId} was decided`;",
    create("message"),
    "};",
  ].join("\n");
  const [body] = oneFile(source);
  expect(body.uses).toEqual(["orderCase"]);
  expect(body.text).toContain("was decided");
  expect(body.resolved).toBe(false);
});

it("enumerates a body composed by a helper, and names the helper", () => {
  // The helper's text is in another file, so there is no identifier to follow: the body is
  // enumerated by the helper's name, which is why ORDER_HELPERS is a list and why the register
  // is a list of what is known rather than a proof that nothing else exists.
  const source = create("helpNotificationBody(input)");
  const [body] = oneFile(source);
  expect(body.helper).toBe("helpNotificationBody");
  expect(body.uses).toEqual([]);
  expect(body.resolved).toBe(false);
});

it("ignores a body that names no order at all", () => {
  expect(oneFile(create('`Your payment method was updated.`'))).toEqual([]);
});

it("fails a body that is neither fixed nor registered", () => {
  const bodies = oneFile(create("`Order ${order.id} was closed.`"));
  const findings = verify(bodies, []);
  expect(findings).toHaveLength(1);
  expect(findings[0]).toContain("NOT IN THE REGISTER");
});

it("fails a register entry whose body was fixed, so the register cannot outlive the work", () => {
  const bodies = oneFile(create("`Order ${orderRef(order.id, order.orderNumber)} was closed.`"));
  const findings = verify(bodies, [{ file: "apps/order-service/src/thing.ts", match: "was closed" }]);
  expect(findings).toHaveLength(1);
  expect(findings[0]).toContain("STALE ENTRY");
});

it("claims two identical bodies in one file by occurrence, and leaves the second entry stale when one is fixed", () => {
  const source = create("message") + "let message: string;\nmessage = `Order ${order.id} was closed.`;\n";
  const bodies = oneFile(source + create("message"));
  const entries = [
    { file: "apps/order-service/src/thing.ts", match: "was closed" },
    { file: "apps/order-service/src/thing.ts", match: "was closed", occurrence: 2 },
  ];
  expect(verify(bodies, entries)).toEqual([]);
  // One of the two is fixed: the second entry has nothing left to claim.
  const fixed = oneFile(create("`Order ${orderRef(order.id, order.orderNumber)} was closed.`"));
  const findings = verify(fixed, entries);
  expect(findings.some((finding: string) => finding.startsWith("STALE ENTRY"))).toBe(true);
});

describe("the register in the tree", () => {
  const listFiles = (root: string) => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".next", "dist"].includes(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.ts$/.test(entry.name) && !/\.spec\./.test(entry.name)) files.push(full);
      }
    };
    ["apps", "packages"].forEach((dir) => walk(path.join(root, dir)));
    return files;
  };

  const bodies = scan(ROOT, (file: string) => fs.readFileSync(file, "utf8"), listFiles);
  const register = JSON.parse(fs.readFileSync(REGISTER, "utf8"));

  it("finds every body that names an order, and none that does not", () => {
    // The count is the row's fact: a same-line grep found six, one level into the reads found
    // seventeen, and the bodies built from a shorthand `message` made twenty. A body added or
    // fixed without the register is the next finding, not a silent regression.
    // 21 with the buyer's reinstated-refund notice (#1664): it names the order in its redirect link
    // and its sentence names the amount, so it is one more body and one more register entry rather
    // than a fixed one - the restore's read of the order does not select its number.
    //
    // 22 with the delivery-reversal notice (#2324): it is a new body, and it is resolved rather
    // than registered - the handler reads the whole order row, so its sentence prints the number
    // the buyer's own pages print instead of the hex id. A body that has the row in scope does not
    // belong in the register, which is what the register's own third case says.
    //
    // 23 with the refund escalation's notice (row 4378): a new body and a registered one, because it
    // prints the order id for an OPERATOR to find the row with - it renders nothing a buyer reads -
    // and it stays open until an operator surface prints the number instead. A body that names the
    // order is what the count is for, whichever audience it serves.
    //
    // 25 with the buyer's notice that a chargeback loss closed their refund: a new body, and one
    // that PRINTS the number rather than joining the register - the copy takes it as an argument and
    // the two routes that send it read the column. That is why the register lost the entry it held
    // for the hand-settle path's copy of the same sentence: fixing the builder fixed both callers,
    // and an entry for a body that can print the number weakens the check that keeps this list
    // honest.
    // 26 with the buyer's notice that a queued refund was brought down to the bank's figure: a new
    // body, and one that PRINTS the number - it is the same copy module the close's notice uses, so it
    // takes the order's number as an argument and the register does not gain an entry for it.
    expect(bodies.length).toBe(26);
    expect(bodies.filter((body: any) => body.resolved).length).toBe(18);
  });

  it("is exactly the list of open bodies, with no stale entries", () => {
    expect(verify(bodies, register.entries)).toEqual([]);
  });

  it("says what each open body needs, and every reason names a change rather than a hope", () => {
    const needs = new Set(["projection", "read", "import", "signature", "helper"]);
    for (const entry of register.entries) {
      expect(needs.has(entry.needs)).toBe(true);
      expect(entry.why.length).toBeGreaterThan(40);
    }
  });
});

describe("the boundary the reader stops at", () => {
  // A body is only as good as the function it is read inside, and which declaration that is
  // cannot be answered by proximity. The reader used to take the nearest UNINDENTED declaration
  // above a body as its boundary, so a function declared two spaces in was no boundary at all and
  // the walk fell back to the top of the file: a body inside `second` printing `${order.id}` was
  // credited with `first`'s read, as a prisma-read carrying the number, when `order` is not
  // declared in `second` at all. The nearest indented declaration is no better - a helper
  // declared above the body in the same function is nearer than the function itself, and taking
  // it cuts the window below the read that feeds the body. A reader that resolves a body by
  // proximity is the same defect as one that resolves it by an anchor, pointed the other way, so
  // the boundary is the innermost declaration whose brace range actually contains the body line.
  it("does not credit a body with a read from the function above it", () => {
    const source = [
      "async function first(prisma: any) {",
      "  const order = await prisma.orders.findUnique({ where: { id: 1 } });",
      "  return order;",
      "}",
      "",
      "  async function second(req: any, res: any) {",
      create("`Order ${order.id}`"),
      "  }",
    ].join("\n");
    const [body] = oneFile(source);
    // `order` is not declared in `second`, so nothing here says the row carries a number.
    expect(body.resolved).toBe(false);
    expect(body.provenance[0].kind).toBe("unknown");
  });

  it("still reads a body from a read inside the same indented function", () => {
    const source = [
      "  async function second(prisma: any) {",
      "    const order = await prisma.orders.findUnique({ where: { id: 1 }, select: { id: true, orderNumber: true } });",
      create("`Order ${orderReferenceOf(order)} was closed.`"),
      "  }",
    ].join("\n");
    const [body] = oneFile(source);
    expect(body.resolved).toBe(true);
    expect(body.provenance[0].kind).toBe("prisma-read");
  });

  it("is not cut off by a helper declared above the body in the same function", () => {
    const source = [
      "async function handler(prisma: any) {",
      "  const order = await prisma.orders.findUnique({ where: { id: 1 }, select: { id: true, orderNumber: true } });",
      "  const build = async (x: any) => { return x; };",
      create("`Order ${orderReferenceOf(order)} was closed.`"),
      "}",
    ].join("\n");
    const [body] = oneFile(source);
    expect(body.resolved).toBe(true);
    expect(body.provenance[0].kind).toBe("prisma-read");
  });
});
