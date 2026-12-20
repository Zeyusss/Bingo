// Row 2337, the exit that keeps the barrier from being a dead end: a person looked and the
// money never went out.
//
// The route writes the answer and nothing about the money - the case stays decided, the
// reservation stays where the decision put it - and it claims on the mark itself, so a case
// that was settled, reopened or already declared between the admin's read and this write
// answers 409 rather than a success for a row somebody else has answered.
const updateMany = jest.fn();
const findUnique = jest.fn();

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    order_cases: {
      findUnique: (...args: any[]) => findUnique(...args),
      updateMany: (...args: any[]) => updateMany(...args),
    },
  },
}));
jest.mock("@packages/error-handler/send-api-error", () => ({
  sendApiError: jest.fn((res: any, code: number, message: string) => res.status(code).json({ message })),
}));

const { declarePayoutNotRecorded } = require("../../apps/order-service/src/controllers/order/cases");
const { PAYOUT_NOTE_TOO_SHORT } = require("@packages/utils/case-note");

const res = () => {
  const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
  return r;
};
const req = (body: any = {}, id = "case-1") => ({ params: { id }, body, user: { id: "admin-1" } });

beforeEach(() => {
  jest.clearAllMocks();
  findUnique.mockResolvedValue({ id: "case-1", orderId: "order-1", status: "decided", refundStatus: "manual_pending" });
  updateMany.mockResolvedValue({ count: 1 });
});

it("records the declaration and clears the mark without touching the money", async () => {
  const r = res();
  await declarePayoutNotRecorded(req({ note: "Bank statement and the provider's list, both empty" }), r);

  expect(r.status).toHaveBeenCalledWith(200);
  const args = updateMany.mock.calls[0][0];
  // The claim is the mark: a row that is not stamped is not a row this route answers for.
  expect(args.where).toEqual({
    id: "case-1",
    status: "decided",
    refundStatus: "manual_pending",
    handPayoutOverdueAt: { isSet: true, not: null },
  });
  // And the write is the answer, not a money column: no refundStatus, no settled figure, no
  // reservation. A route that closed the case here would destroy the decision.
  expect(args.data.handPayoutOverdueAt).toBeNull();
  expect(args.data.handPayoutUnrecordedDeclaredAt).toBeInstanceOf(Date);
  expect(args.data.handPayoutUnrecordedDeclaredBy).toBe("admin-1");
  expect(args.data.handPayoutUnrecordedNote).toBe("Bank statement and the provider's list, both empty");
  expect(args.data.refundStatus).toBeUndefined();
  expect(args.data.refundSettledMinor).toBeUndefined();
  expect(args.data.refundOwedMinor).toBeUndefined();
});

it("refuses without a sentence, because a declaration with no words is a click", async () => {
  const r = res();
  await declarePayoutNotRecorded(req({ note: "  " }), r);

  expect(r.status).toHaveBeenCalledWith(400);
  expect(updateMany).not.toHaveBeenCalled();
});

// The two cases below are about a status code, not about length: their fixtures carry a note long
// enough to clear any plausible rule, so a change to `PAYOUT_NOTE_MIN_CHARS` fails the case that is
// about the rule rather than these two. A note just over the current minimum would red here on a
// length change and read as a broken 409.
it("answers 409 rather than a false success when the row moved first", async () => {
  updateMany.mockResolvedValue({ count: 0 });
  const r = res();
  await declarePayoutNotRecorded(req({ note: "Checked the bank statement and the provider's payout list, both empty" }), r);

  expect(r.status).toHaveBeenCalledWith(409);
  expect(r.json.mock.calls[0][0].message).toContain("not waiting on an unrecorded payout any more");
});

it("404s on a case that does not exist", async () => {
  findUnique.mockResolvedValue(null);
  const r = res();
  await declarePayoutNotRecorded(req({ note: "Checked the bank statement and the provider's payout list, both empty" }), r);

  expect(r.status).toHaveBeenCalledWith(404);
  expect(updateMany).not.toHaveBeenCalled();
});

// The gate the panel pins is the panel's. This is the same claim on the side that matters: the
// route is what the unattended sweep reads, and a declaration is what tells it not to pay a buyer
// twice. "ok." is three characters, which is what the client's old gate and this check both
// accepted - a note that clears a three-character bar is not a sentence, and nothing else on the
// row records what the person actually checked.
it("refuses a three-character note, so 'ok.' cannot record a declaration", async () => {
  const r = res();
  await declarePayoutNotRecorded(req({ note: "ok." }), r);

  expect(r.status).toHaveBeenCalledWith(400);
  expect(r.json.mock.calls[0][0].message).toBe(PAYOUT_NOTE_TOO_SHORT);
  expect(updateMany).not.toHaveBeenCalled();
});

it("accepts the same declaration once the note is a sentence", async () => {
  const note = "Stripe shows no payout and the bank has none";
  const r = res();
  await declarePayoutNotRecorded(req({ note }), r);

  expect(r.status).toHaveBeenCalledWith(200);
  expect(updateMany.mock.calls[0][0].data.handPayoutUnrecordedNote).toBe(note);
});

it("counts the sentence after trimming, so padding around a short note does not pass", async () => {
  const r = res();
  await declarePayoutNotRecorded(req({ note: "        ok.        " }), r);

  expect(r.status).toHaveBeenCalledWith(400);
  expect(updateMany).not.toHaveBeenCalled();
});

// The boundary, not the neighbourhood. Every case above tests a short note against a long one, and
// all of them stay green if the number moves: they say "three is too few" and "twenty-three is
// enough", which is true at 30 as well. These two pin the value itself - nineteen characters is
// refused and twenty is accepted - so raising the constant to 30 reds here rather than quietly
// tightening the rule on people, and the cut that does it has to say so in its own body.
it("refuses a nineteen-character note, one character under the rule", async () => {
  const note = "no payout at Stripe"; // nineteen: one under
  expect(note.length).toBe(19);
  const r = res();
  await declarePayoutNotRecorded(req({ note }), r);

  expect(r.status).toHaveBeenCalledWith(400);
  expect(r.json.mock.calls[0][0].message).toBe(PAYOUT_NOTE_TOO_SHORT);
  expect(updateMany).not.toHaveBeenCalled();
});

it("accepts the same note with one more character", async () => {
  const note = "no payout at Stripe."; // twenty: exactly the rule
  expect(note.length).toBe(20);
  const r = res();
  await declarePayoutNotRecorded(req({ note }), r);

  expect(r.status).toHaveBeenCalledWith(200);
  expect(updateMany.mock.calls[0][0].data.handPayoutUnrecordedNote).toBe(note);
});
