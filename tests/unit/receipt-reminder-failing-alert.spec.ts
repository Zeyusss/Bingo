// The receipt sweep's own run record already says it failed - what these pin is the part the
// record cannot do: reach a person. The counts decide whether the notice is written at all, the
// claim decides how often, and the message has to say which of the two numbers it names is the
// tripwire.
import {
  alertReceiptReminderFailures,
  RECEIPT_REMINDER_ALERT_WINDOW_SECONDS,
  receiptReminderAlertKey,
  receiptReminderFailingTitle,
} from "../../apps/order-service/src/jobs/lifecycle-alerts";

const admin = { id: "admin-1", isDeleted: false, isBlocked: false };

const db = (oldest: any = admin) => ({
  users: { findFirst: jest.fn().mockResolvedValue(oldest) },
  notifications: { create: jest.fn().mockResolvedValue({}) },
});
const log = () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() });
const redis = (claim: any = "OK") => ({ set: jest.fn().mockResolvedValue(claim), del: jest.fn().mockResolvedValue(1) });

const counts = (over: Partial<{ failed: number; failedSends: number; confirmedUnasked: number; stranded: string[] }> = {}) => ({
  failed: 3,
  failedSends: 3,
  confirmedUnasked: 0,
  stranded: ["order-a", "order-b", "order-c"],
  ...over,
});

beforeEach(() => jest.clearAllMocks());

it("tells the admin, through the client and the recipient it was given", async () => {
  const client = db();
  const written = await alertReceiptReminderFailures(client, log(), redis(), counts());

  expect(written).toBe(true);
  expect(client.notifications.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      title: receiptReminderFailingTitle(3),
      receiverId: "admin-1",
      creatorId: "admin-1",
      redirect_link: "/dashboard/orders",
    }),
  });
});

it("takes the claim for the job once per window, not once per run", async () => {
  const handle = redis();
  await alertReceiptReminderFailures(db(), log(), handle, counts());

  // The exact command: the job's own key, the window in seconds, and NX so a second run in the
  // window cannot take it. A claim without NX would reset the window on every run and never
  // expire into a second notice either.
  expect(handle.set).toHaveBeenCalledWith(
    receiptReminderAlertKey(),
    "3",
    "EX",
    RECEIPT_REMINDER_ALERT_WINDOW_SECONDS,
    "NX",
  );
});

it("says nothing while the window is held", async () => {
  const client = db();
  const written = await alertReceiptReminderFailures(client, log(), redis(null), counts());

  expect(written).toBe(false);
  expect(client.notifications.create).not.toHaveBeenCalled();
});

it("says nothing on a run that handled everything, and does not spend the window", async () => {
  const client = db();
  const handle = redis();
  const written = await alertReceiptReminderFailures(client, log(), handle, counts({ failed: 0, failedSends: 0, stranded: [] }));

  expect(written).toBe(false);
  expect(handle.set).not.toHaveBeenCalled();
  expect(client.notifications.create).not.toHaveBeenCalled();
});

it("names the stranded orders and both counts, so the reader knows where to look and what is a tripwire", async () => {
  const client = db();
  await alertReceiptReminderFailures(client, log(), redis(), counts({ failed: 4, failedSends: 3, confirmedUnasked: 1 }));

  const message = client.notifications.create.mock.calls[0][0].data.message as string;
  expect(message).toContain("order-a, order-b, order-c");
  expect(message).toContain("4 delivered cash order(s)");
  // The send failures are named apart from the rest, because a page can fail for a reason that
  // is not the send.
  expect(message).toContain("3 of them because the reminder itself could not be sent");
  // The tripwire is named, with what a non-zero value means: the confirm stopped reading the
  // sent stamp. Without this sentence the number reads as buyers who ignored a message.
  expect(message).toContain("Confirmed with no reminder sent: 1");
  expect(message).toContain("stopped reading the sent stamp");
});

it("does not spend the window when there is no admin to tell, and says the notice was not written", async () => {
  const client = db(null);
  const handle = redis();
  const logger = log();
  const written = await alertReceiptReminderFailures(client, logger, handle, counts());

  expect(written).toBe(false);
  expect(handle.set).not.toHaveBeenCalled();
  expect(client.notifications.create).not.toHaveBeenCalled();
  expect(logger.warning.mock.calls[0][0]).toContain("no admin account exists");
});

it("writes the notice even when the claim cannot be taken, and says it may repeat", async () => {
  const client = db();
  const logger = log();
  const handle = redis();
  handle.set.mockRejectedValue(new Error("redis is down"));
  const written = await alertReceiptReminderFailures(client, logger, handle, counts());

  // An alert that can be lost because Redis is down is the wrong trade for one whose whole
  // subject is a failure nobody heard about.
  expect(written).toBe(true);
  expect(client.notifications.create).toHaveBeenCalled();
  expect(logger.warning.mock.calls[0][0]).toContain("could not be taken");
});

it("gives the claim back when the write itself fails, so the next run tries again", async () => {
  const client = db();
  client.notifications.create.mockRejectedValue(new Error("write refused"));
  const logger = log();
  const handle = redis();
  const written = await alertReceiptReminderFailures(client, logger, handle, counts());

  expect(written).toBe(false);
  expect(handle.del).toHaveBeenCalledWith(receiptReminderAlertKey());
  expect(logger.error).toHaveBeenCalled();
});

// The subject is what a reader sees without opening anything, and it has to say whether this is
// one order or many: a single order that keeps failing writes this notice every six hours until
// someone fixes it, and a title with no count makes every repeat look like a new event.
it("says in the subject whether it is one order or many", async () => {
  expect(receiptReminderFailingTitle(1)).toBe("1 delivered order was not asked whether it arrived");
  expect(receiptReminderFailingTitle(37)).toBe("37 delivered orders were not asked whether they arrived");

  const one = db();
  await alertReceiptReminderFailures(one, log(), redis(), counts({ failed: 1, failedSends: 1, stranded: ["order-a"] }));
  expect(one.notifications.create.mock.calls[0][0].data.title).toBe(receiptReminderFailingTitle(1));

  const many = db();
  await alertReceiptReminderFailures(many, log(), redis(), counts({ failed: 37, failedSends: 37, stranded: [] }));
  expect(many.notifications.create.mock.calls[0][0].data.title).toBe(receiptReminderFailingTitle(37));
  // The subject counts the sends, not the whole failure count: an order "was not asked" when the
  // send failed, and a run that failed for another reason is a different fact the message names
  // separately. A title carrying the larger number would overstate what a buyer is waiting on.
  const mixed = db();
  await alertReceiptReminderFailures(mixed, log(), redis(), counts({ failed: 37, failedSends: 2, stranded: [] }));
  expect(mixed.notifications.create.mock.calls[0][0].data.title).toBe(receiptReminderFailingTitle(2));
  // Different subjects for different sizes, so the list cannot show two events as one.
  expect(receiptReminderFailingTitle(1)).not.toBe(receiptReminderFailingTitle(37));
});
