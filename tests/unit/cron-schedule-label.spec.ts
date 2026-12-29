// Row 1457: the cron dashboard's FREQUENCY column was a hand-typed string per job, in the
// admin-service's JOB_DISPLAY, beside the expression the service publishes. Nothing compared
// the two, so a schedule change left the label describing the schedule it used to have: the
// page read "Every 3 days at 2:00 PM UTC" for a job registered as `0 14 */2 * *`, and no test
// could have caught it, because the label was the only copy of the fact.
//
// The label is now derived from the expression at the moment the cron is registered
// (packages/libs/job-schedule-label, called from scheduleJob), so the sentence and the
// schedule are one call. What is left for a case to hold is the part derivation cannot
// guarantee on its own:
//
//   - every cron in the tree gets a sentence, and a shape this cannot read is a failure
//     rather than a guess - which is what makes a job added tomorrow red here instead of
//     shipping whatever the describer happened to say;
//   - no id that is on a schedule carries a hand-typed label, so the table cannot grow the
//     field back one entry at a time;
//   - the row prints the label the registration produced, and falls back to the expression
//     rather than to a blank when a payload predates the label.
//
// The walk reuses scripts/check-job-timezones' own argument splitter and expression reader,
// so the tree is read the same way the CLI check reads it.
import fs from "fs";
import os from "os";
import path from "path";

jest.mock("@packages/libs/job-runs", () => ({
  __esModule: true,
  getJobRegistry: jest.fn(),
  getRecordedJobIds: jest.fn(),
  // The controller reads the two lists through `readCronJobSources`, which keeps a failed
  // read as a fact instead of collapsing it into `[]` (row 2104). These cases drive the
  // real controller, so the mock has to answer it in terms of the same mocks they set up.
  readCronJobSources: jest.fn(async () => {
    const mod: any = jest.requireMock("@packages/libs/job-runs");
    return { registry: await mod.getJobRegistry(), recorded: await mod.getRecordedJobIds(), readError: null };
  }),
  // The tagged lookup the controller now asks for. Built from the same `getLastJobRun`
  // mock, so a case that stubs a null still reads as a job that never ran.
  getLastRunOfSchedule: jest.fn(async (id: string) => {
    const mod: any = jest.requireMock("@packages/libs/job-runs");
    const run = await mod.getLastJobRun(id);
    return run ? { state: "ran", jobId: id, run } : { state: "never_ran", jobId: id };
  }),
  getLastJobRun: jest.fn(),
  getJobHistory: jest.fn().mockResolvedValue([]),
  getJobRecordFailures: jest.fn().mockResolvedValue([]),
  // The real one: the row's status word depends on it, and a stub here would let these
  // cases pass while the page said nothing true about a job that stopped.
  jobRunOverdue: (input: { expression: string; lastStartedAt: Date | null }) =>
    jest.requireActual("@packages/libs/job-runs").jobRunOverdue(input),
  // Nothing is in flight in these cases; they are about what the row says about a schedule.
  getJobStartedAt: jest.fn(async () => null),
  // scheduleJob marks a run as in flight for the dashboard, so a mock of this module has to
  // carry these or every registered job throws.
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
  // The join between a schedule's name and the name its runs are recorded under is the real
  // one: the tree's ids and the display table's keys are in the two spellings.
  canonicalJobId: (id: string) =>
    jest.requireActual("@packages/libs/job-runs").canonicalJobId(id),
}));
jest.mock("@packages/middleware/params", () => ({
  __esModule: true,
  pathParam: (req: { params?: Record<string, string> }, key: string) => req?.params?.[key],
}));

import {
  getJobHistory,
  getJobRecordFailures,
  getJobRegistry,
  getLastJobRun,
  getRecordedJobIds,
} from "@packages/libs/job-runs";
import { describeSchedule } from "@packages/libs/job-schedule-label";
import { registeredJobSpecs, scheduleJob } from "../../packages/libs/lifecycle";
import {
  expression,
  jobFilesOnDisk,
  splitArgs,
  unreadJobFiles,
  zoneOf,
} from "../../scripts/check-job-timezones";
import {
  JOB_DISPLAY,
  getAllCronJobs,
} from "../../apps/admin-service/src/controllers/cron-jobs";

const ROOT = path.join(__dirname, "../..");
const FIXTURES = path.join(__dirname, "fixtures/cron-labels");

const canonical = (id: string): string =>
  jest.requireActual("@packages/libs/job-runs").canonicalJobId(id);

// ─── The shapes the sentence has to read ────────────────────────────────────

describe("what the page says about a schedule", () => {
  it.each([
    // The cadences, which do not care which clock they run on.
    ["*/2 * * * *", undefined, "Every 2 minutes"],
    ["*/10 * * * *", undefined, "Every 10 minutes"],
    ["*/15 * * * *", undefined, "Every 15 minutes"],
    ["0 * * * *", undefined, "Hourly"],
    ["17 * * * *", undefined, "Hourly at :17"],
    // The fixed hours, which do, so the clock is in the sentence.
    ["0 3 * * *", "UTC", "Daily at 03:00 UTC"],
    ["0 3 * * *", "Africa/Cairo", "Daily at 03:00 Cairo"],
    ["0 10 * * *", "UTC", "Daily at 10:00 UTC"],
    ["0 14 */2 * *", "UTC", "Every 2 days at 14:00 UTC"],
    ["0 3 * * 0", "UTC", "Weekly on Sunday at 03:00 UTC"],
    ["0 3 * * 7", "UTC", "Weekly on Sunday at 03:00 UTC"],
    ["0 4 1 * *", "UTC", "Monthly on the 1st at 04:00 UTC"],
    ["0 4 22 * *", "UTC", "Monthly on the 22nd at 04:00 UTC"],
    ["0 4 13 * *", "UTC", "Monthly on the 13th at 04:00 UTC"],
  ])("reads %s in %s as %s", (cron, zone, expected) => {
    expect(describeSchedule(cron, zone)).toBe(expected);
  });

  // The 24-hour clock is the page's own: the run beside this column reads
  // "11 Dec 2026, 05:00", and a label reading "5:00 AM" asks the reader to work out whether
  // the two are the same moment. Four entries in the hand-typed table did exactly that.
  it("prints an hour the way the run beside it prints one", () => {
    expect(describeSchedule("0 15 * * *", "UTC")).toBe("Daily at 15:00 UTC");
    expect(describeSchedule("0 15 * * *", "UTC")).not.toMatch(/AM|PM/);
  });

  it.each([
    // A fixed hour with no clock is the sentence this must never write: it is true in every
    // zone and means a different moment in each.
    ["0 3 * * *", undefined],
    // A list of hours is a sentence with an "and" in it, which has no arm here.
    ["0 3,15 * * *", "UTC"],
    // A range, and a step over the hour field: several hours a day, not one.
    ["0 9-17 * * *", "UTC"],
    ["0 */6 * * *", "UTC"],
    // A minute step inside a pinned hour is not a cadence.
    ["*/15 3 * * *", "UTC"],
    // Cron ORs the two day fields when both are restricted, which is two schedules sharing
    // one line and not one sentence.
    ["0 3 1 * 0", "UTC"],
    ["0 3 1,15 * *", "UTC"],
    // A month restriction needs a season in the words.
    ["0 3 1 3 *", "UTC"],
    // Out of range, six fields, and not a cron at all.
    ["60 * * * *", "UTC"],
    ["0 24 * * *", "UTC"],
    ["0 3 * * * *", "UTC"],
    ["daily", "UTC"],
  ])("refuses %s in %s rather than guessing", (cron, zone) => {
    expect(describeSchedule(cron, zone)).toBeNull();
  });
});

// ─── Every registration in the tree ─────────────────────────────────────────

type Registration = {
  where: string;
  id: string | null;
  expression: string | null;
  zone: string | null;
};

// The literal a `const NAME = "..."` binds, wherever the declaration lives. Written with a
// string rather than a literal so the quote characters in the pattern are the ones a
// declaration uses, not the ones this file happens to be written in.
const constantIn = (text: string, name: string): string | null => {
  const pattern = new RegExp(
    "const\\s+" + name + "\\s*(?::[^=]+)?=\\s*(['\"`])([^'\"`]*)\\1",
  );
  const match = pattern.exec(text);
  return match ? match[2].trim() : null;
};

const importSpecifier = (text: string, name: string): string | null => {
  const pattern = new RegExp(
    "import\\s*\\{[^}]*\\b" + name + "\\b[^}]*\\}\\s*from\\s*(['\"])([^'\"]+)\\1",
  );
  const match = pattern.exec(text);
  return match ? match[2] : null;
};

// A job id written as a constant is still a job id: chatting-service's dead-letter sweep
// passes DEAD_LETTER_JOB_ID, which it imports from ../dead-letter. Read from the file that
// declares it - the file itself first, then one import hop - and a name this cannot resolve
// stays null, so the finding is a missing sentence rather than a guess.
const resolveId = (root: string, relative: string, rawId: string): string | null => {
  const literal = /^(['"`])([\s\S]*)\1$/.exec(rawId);
  if (literal) return literal[2].trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(rawId)) return null;

  const file = path.join(root, relative);
  const text = fs.readFileSync(file, "utf8");
  const here = constantIn(text, rawId);
  if (here !== null) return here;

  const specifier = importSpecifier(text, rawId);
  if (specifier === null || !specifier.startsWith(".")) return null;
  const base = path.resolve(path.dirname(file), specifier);
  for (const candidate of [base + ".ts", path.join(base, "index.ts")]) {
    if (fs.existsSync(candidate)) {
      const found = constantIn(fs.readFileSync(candidate, "utf8"), rawId);
      if (found !== null) return found;
    }
  }
  return null;
};

const registrationsIn = (root: string): { registrations: Registration[]; read: string[] } => {
  const read = jobFilesOnDisk(root);
  const registrations: Registration[] = [];
  for (const relative of read) {
    const text = fs.readFileSync(path.join(root, relative), "utf8");
    const marker = "scheduleJob(";
    for (let at = text.indexOf(marker); at !== -1; at = text.indexOf(marker, at + 1)) {
      const args = splitArgs(text, at + "scheduleJob".length);
      const cron = expression({ args });
      const zone = zoneOf({ args });
      registrations.push({
        where: relative + ":" + text.slice(0, at).split("\n").length,
        id: resolveId(root, relative, (args[0] ?? "").trim()),
        expression: typeof cron === "string" ? cron : null,
        zone: typeof zone === "string" ? zone : null,
      });
    }
  }
  return { registrations, read };
};

// What is wrong with one registration, in a line a person can act on. An id or an expression
// this cannot read is a finding, not a skip: a check that silently passes the calls it could
// not parse is the check that says nothing about the job someone just added.
const findings = (registrations: Registration[]): string[] => {
  const out: string[] = [];
  for (const registration of registrations) {
    if (registration.id === null) {
      out.push(registration.where + ": the job id is not a literal or a resolvable constant");
      continue;
    }
    if (registration.expression === null) {
      out.push(registration.id + " (" + registration.where + "): the cron is not a literal");
      continue;
    }
    const label = describeSchedule(registration.expression, registration.zone ?? undefined);
    if (label === null) {
      out.push(
        registration.id +
          " (" +
          registration.where +
          "): no sentence for \"" +
          registration.expression +
          "\" on " +
          (registration.zone ?? "an unnamed clock"),
      );
      continue;
    }
    // A label that is the expression is not a sentence: it would put the cron in two columns
    // and leave the reader no better off than reading the first one.
    if (label === registration.expression) {
      out.push(registration.id + " (" + registration.where + "): the label repeats the expression");
    }
  }
  return out;
};

// The other half of the same rule: an id that is on a schedule carries no hand-typed label.
// This is what the table used to be, all the way through, and the field comes back one entry
// at a time unless something holds it.
const handTypedOnScheduled = (
  display: Record<string, { frequency?: string }>,
  registrations: Registration[],
): string[] => {
  const scheduled = new Set<string>();
  for (const registration of registrations) {
    if (registration.id === null) continue;
    scheduled.add(canonical(registration.id));
  }
  const out: string[] = [];
  for (const [id, entry] of Object.entries(display)) {
    if (entry.frequency === undefined) continue;
    if (scheduled.has(canonical(id))) {
      out.push(id + ": \"" + entry.frequency + "\" is hand-typed for a job that is on a schedule");
    }
  }
  return out;
};

describe("every scheduleJob in the tree", () => {
  const { registrations, read } = registrationsIn(ROOT);

  it("is read from a walk that saw the job files on disk", () => {
    // Fail closed: a walk that read nothing is a broken instrument, and it would report a
    // clean tree with the same confidence as a real run.
    expect(read.length).toBeGreaterThan(0);
    expect(registrations.length).toBeGreaterThan(0);
    expect(unreadJobFiles(ROOT, read)).toEqual([]);
  });

  it("has a sentence, and a shape that has none is named", () => {
    expect(findings(registrations)).toEqual([]);
  });

  it("carries no hand-typed label in the display table", () => {
    expect(handTypedOnScheduled(JOB_DISPLAY, registrations)).toEqual([]);
  });

  it("leaves the one hand-typed sentence to the id that is not on a schedule", () => {
    // The exception is not an oversight, it is the id with no cron to read: the chat consumer
    // records a run when its drop breaker trips, and there is no schedule to describe.
    const handTyped = Object.entries(JOB_DISPLAY)
      .filter(([, entry]) => entry.frequency !== undefined)
      .map(([id]) => id);
    expect(handTyped).toEqual(["chat_message_writer"]);
  });
});

// ─── A job added tomorrow ───────────────────────────────────────────────────

const materialise = (name: string): string => {
  const to = fs.mkdtempSync(path.join(os.tmpdir(), "cron-labels-" + name + "-"));
  const copy = (from: string, into: string) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(path.join(into, entry.name), { recursive: true });
        copy(source, path.join(into, entry.name));
      } else {
        fs.copyFileSync(source, path.join(into, entry.name.replace(/\.txt$/, "")));
      }
    }
  };
  copy(path.join(FIXTURES, name), to);
  return to;
};

describe("a job added tomorrow", () => {
  let tree: string;
  beforeAll(() => {
    tree = materialise("newJob");
  });
  afterAll(() => {
    fs.rmSync(tree, { recursive: true, force: true });
  });

  it("is read even though nothing knew it was there", () => {
    const { registrations } = registrationsIn(tree);
    expect(registrations.map((registration) => registration.id)).toEqual(["new-hourly-pair"]);
  });

  it("reds when its schedule is a shape the page has no sentence for", () => {
    const found = findings(registrationsIn(tree).registrations);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("new-hourly-pair");
    expect(found[0]).toContain("0 3,15 * * *");
  });

  it("reds when it is given a hand-typed label instead of a derived one", () => {
    // The shape the table had: a new job, an entry written by hand, nothing comparing the
    // sentence with the expression. This is the case that fails on the new job rather than on
    // today's rows drifting.
    const { registrations } = registrationsIn(tree);
    expect(
      handTypedOnScheduled(
        { new_hourly_pair: { frequency: "Twice a day at 3am and 3pm" } },
        registrations,
      ),
    ).toHaveLength(1);
  });
});

// ─── The label travels with the registration ────────────────────────────────

const started: { stop?: () => void }[] = [];
afterEach(() => {
  for (const task of started) task?.stop?.();
  started.length = 0;
});

describe("a registered job", () => {
  it("carries the sentence its own expression produced", () => {
    started.push(scheduleJob("label-probe", "*/45 * * * *", () => undefined));

    expect(registeredJobSpecs().find((spec) => spec.name === "label-probe")).toEqual({
      name: "label-probe",
      expression: "*/45 * * * *",
      label: "Every 45 minutes",
    });
  });

  it("takes the clock it registered with, not a clock someone typed", () => {
    started.push(
      scheduleJob("label-probe-cairo", "0 6 * * *", () => undefined, {
        timezone: "Africa/Cairo",
      }),
    );

    expect(
      registeredJobSpecs().find((spec) => spec.name === "label-probe-cairo")?.label,
    ).toBe("Daily at 06:00 Cairo");
  });
});

// ─── The row ────────────────────────────────────────────────────────────────

// The row as the page receives it, for the fields these cases read. A row has more than this
// (status, lastRun, overdue); naming the five a case asserts is what keeps the assertion
// honest about what it is looking at.
type CronRow = {
  id: string;
  name: string;
  category: string;
  schedule: string;
  frequency: string;
  // True when `frequency` is the expression rather than a sentence, which is what the page reads to
  // print it in the schedule's own font.
  frequencyIsExpression: boolean;
  registered: boolean;
};

type FakeResponse = { status: jest.Mock; json: jest.Mock };

const makeRes = (): FakeResponse => {
  const res = {} as FakeResponse;
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

type Handler = Parameters<typeof getAllCronJobs>;

const rows = async (
  registry: { id: string; expression: string; service: string; label?: string | null }[],
  recorded: string[] = [],
) => {
  (getJobRegistry as jest.Mock).mockResolvedValue(registry);
  (getRecordedJobIds as jest.Mock).mockResolvedValue(recorded);
  (getJobRecordFailures as jest.Mock).mockResolvedValue([]);
  (getJobHistory as jest.Mock).mockResolvedValue([]);
  (getLastJobRun as jest.Mock).mockResolvedValue(null);
  const res = makeRes();
  await getAllCronJobs({ query: {} } as unknown as Handler[0], res as unknown as Handler[1]);
  return res.json.mock.calls[0][0].data.jobs as CronRow[];
};

describe("the row's FREQUENCY", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("is the sentence the service published, so a changed schedule changes it", async () => {
    // The map used to say "Every 15 minutes" for this job, and nothing would have noticed the
    // expression moving to every 45: the row prints what the registration carries, and the
    // registration reads its own cron.
    const jobs = await rows(
      [
        {
          id: "order-mark-abandoned",
          expression: "*/45 * * * *",
          service: "order-service",
          label: "Every 45 minutes",
        },
      ],
      ["order_mark_abandoned"],
    );
    const row = jobs.find((job) => job.id === "order_mark_abandoned");
    if (!row) throw new Error("the payload has no row for order_mark_abandoned");

    expect(row.schedule).toBe("*/45 * * * *");
    expect(row.frequency).toBe("Every 45 minutes");
  });

  it("carries the expression and says so, rather than leaving the cell empty", async () => {
    // A payload from a build that predates the label has no words to show, and a dash in that cell
    // read as missing data - its title, the only thing saying what it meant, is unreachable on a
    // phone. So the frequency carries the expression and `frequencyIsExpression` says which it is,
    // and the page prints it in the schedule's own font: the two cells are visibly the same kind of
    // token, which is what keeps the repeat from reading as a label that failed (row 2043).
    const jobs = await rows(
      [
        {
          id: "order-mark-abandoned",
          expression: "*/45 * * * *",
          service: "order-service",
          label: null,
        },
      ],
      ["order_mark_abandoned"],
    );
    const row = jobs.find((job) => job.id === "order_mark_abandoned");
    if (!row) throw new Error("the payload has no row for order_mark_abandoned");

    expect(row.frequency).toBe("*/45 * * * *");
    expect(row.frequencyIsExpression).toBe(true);
    expect(row.schedule).toBe("*/45 * * * *");
  });

  it("carries the expression when the payload has no label key at all", async () => {
    // The payload the controller's own comment describes: a build that predates the label. There is
    // no `label` key, so `label === null` is false and the flag used to say "words" - which printed
    // the expression in the body font, the label-that-failed reading the flag exists to prevent.
    const jobs = await rows(
      [
        {
          id: "order-mark-abandoned",
          expression: "*/45 * * * *",
          service: "order-service",
        } as { id: string; expression: string; service: string },
      ],
      ["order_mark_abandoned"],
    );
    const row = jobs.find((job) => job.id === "order_mark_abandoned");
    if (!row) throw new Error("the payload has no row for order_mark_abandoned");

    expect(row.frequency).toBe("*/45 * * * *");
    expect(row.frequencyIsExpression).toBe(true);
  });

  it("says the frequency is words when the service published words", async () => {
    const jobs = await rows(
      [
        {
          id: "order-mark-abandoned",
          expression: "*/45 * * * *",
          service: "order-service",
          label: "Every 45 minutes",
        },
      ],
      ["order_mark_abandoned"],
    );
    const row = jobs.find((job) => job.id === "order_mark_abandoned");
    if (!row) throw new Error("the payload has no row for order_mark_abandoned");

    // The flag is what tells the page to use the schedule's font, so a sentence must never carry it.
    expect(row.frequency).toBe("Every 45 minutes");
    expect(row.frequencyIsExpression).toBe(false);
  });

  it("describes a registered job nobody has written a paragraph for", async () => {
    // Four jobs in the tree have no entry in the display table, and the column used to be
    // empty for all of them: the schedule was derived, the words were not.
    const jobs = await rows([
      {
        id: "chat-dead-letter-sweep",
        expression: "17 * * * *",
        service: "chatting-service",
        label: "Hourly at :17",
      },
    ]);
    const row = jobs.find((job) => job.id === "chat-dead-letter-sweep");
    if (!row) throw new Error("the payload has no row for chat-dead-letter-sweep");

    expect(row.name).toBe("chat-dead-letter-sweep");
    expect(row.category).toBe("Undescribed");
    expect(row.frequency).toBe("Hourly at :17");
  });

  it("keeps the one hand-typed sentence, for the id that is not on a schedule", async () => {
    const jobs = await rows([], ["chat_message_writer"]);
    const row = jobs.find((job) => job.id === "chat_message_writer");
    if (!row) throw new Error("the payload has no row for chat_message_writer");

    expect(row.registered).toBe(false);
    expect(row.frequency).toBe("When the drop breaker trips");
  });
});

// Row 2043: a step wider than its field printed a confident wrong label.
//
// Cron keeps only the values that fall inside a field, so `*/90` in minutes fires at :00 and
// `*/40` in day-of-month fires on the 1st - while the label said "Every 90 minutes" and "Every 40
// days" about a job doing neither. The scan above could not catch it: it reds on a null, and a
// collapsed step described itself perfectly confidently. So the bound lives in the describer, and
// these drive the shapes that used to pass.
describe("a step wider than its own field", () => {
  it("refuses a minute step wider than an hour, which cron collapses to :00", () => {
    // Measured at the head this was cut against: both read "Every 90 minutes" and "Every 61
    // minutes", and both fire once an hour at :00.
    expect(describeSchedule("*/90 * * * *")).toBeNull();
    expect(describeSchedule("*/61 * * * *")).toBeNull();
  });

  it("refuses a day-of-month step wider than a month, which cron collapses to the 1st", () => {
    // Read "Every 40 days at 00:00 UTC" at the head this was cut against, for a job that fires
    // on the 1st of each month.
    expect(describeSchedule("0 0 */40 * *", "UTC")).toBeNull();
  });

  it("still describes a step that fits its field, including one exactly as wide as the field", () => {
    expect(describeSchedule("*/30 * * * *")).toBe("Every 30 minutes");
    // Minutes start at 0, so `*/60` leaves :00 alone and a job firing at :00 every hour really does
    // fire every 60 minutes: that field's bound is its width.
    expect(describeSchedule("*/60 * * * *")).toBe("Every 60 minutes");
    // The widest day step the tree actually uses.
    expect(describeSchedule("0 14 */2 * *", "UTC")).toBe("Every 2 days at 14:00 UTC");
  });

  it("refuses a day-of-month step that leaves one fire, where the field's width would have allowed it", () => {
    // Day-of-month starts at 1, so `*/31` leaves the 1st and nothing else - the same one fire a
    // month that `*/32` produces, and `*/32` was already refused. A bound of the field's width would
    // have described it as "every 31 days" for a job that fires 28 to 31 days apart.
    expect(describeSchedule("0 9 */31 * *", "Africa/Cairo")).toBeNull();
    expect(describeSchedule("0 9 */32 * *", "Africa/Cairo")).toBeNull();
    // And the step below it is still described: approximate across month ends is a different defect,
    // and refusing it here would be this bound doing another row's work.
    expect(describeSchedule("0 9 */30 * *", "Africa/Cairo")).toBe("Every 30 days at 09:00 Cairo");
  });
});
