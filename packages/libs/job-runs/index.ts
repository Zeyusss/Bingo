import redis from "../redis";
import { canonicalJobId } from "./job-id";

export type JobRun = {
  status: "Success" | "Failed";
  startedAt: string;
  durationMs: number;
  error?: string;
  details?: Record<string, unknown>;
};

const HISTORY_LENGTH = 20;
const lastKey = (jobId: string) => `cron:last:${jobId}`;
const historyKey = (jobId: string) => `cron:history:${jobId}`;
// One hash field per service, written by the service at boot from the jobs it
// actually registered. The dashboard reads this instead of a list kept in its
// own source, so a job cannot exist in code and be missing from the page.
const REGISTRY_KEY = "cron:registry";
// Every id that has ever recorded a run. The registry is rewritten on each boot
// and loses a job the moment its service stops registering it; this set is what
// lets the dashboard keep showing that job as no longer registered instead of
// dropping it silently.
const RECORDED_KEY = "cron:recorded";

// The rule itself lives in ./job-id so a test can import it without the redis client
// this module pulls in at load.
export { canonicalJobId, JOB_ID_ALIASES } from "./job-id";

export type JobRunRecordHealth = {
  writeFailures: number;
  lastWriteFailure: { at: string; jobId: string; error: string } | null;
};

// A record that could not be written is not nothing: the dashboard goes on
// showing the previous run, which reads exactly like a job that never ran. So
// the failure is counted and remembered here and the dashboard can say so
// (row 402). Process-local, because the point is "this service could not write
// its own record", not a fleet-wide number.
let writeFailures = 0;
let lastWriteFailure: JobRunRecordHealth["lastWriteFailure"] = null;

/** How the record writes have gone, for the surface an operator reads. */
export const jobRunRecordHealth = (): JobRunRecordHealth => ({
  writeFailures,
  lastWriteFailure,
});

export type JobRunRecordHealthPublic = {
  writeFailures: number;
  lastWriteFailure: { at: string; jobId: string } | null;
};

/**
 * The counter in the shape it can be served: /health is mounted before the
 * internal token check and the gateway proxies it, so it is readable without
 * auth, and the failure message can carry an internal host and port from a Redis
 * connect error. The message stays where it was recorded, in the audit row; what
 * goes out is the count and which job was last lost.
 */
export const publicJobRecordHealth = (): JobRunRecordHealthPublic => {
  const health = jobRunRecordHealth();
  return {
    writeFailures: health.writeFailures,
    lastWriteFailure: health.lastWriteFailure
      ? { at: health.lastWriteFailure.at, jobId: health.lastWriteFailure.jobId }
      : null,
  };
};

/** Test seam: the counters are module state and a suite shares one module. */
export const resetJobRunRecordHealth = (): void => {
  writeFailures = 0;
  lastWriteFailure = null;
};

/**
 * Remembers how a scheduled job ran so the admin dashboard can show it.
 * Jobs run in different services, so the record lives in Redis. It never
 * throws: a Redis problem must not break the job itself. A failure is counted
 * and logged rather than swallowed, so "the job ran and we could not record it"
 * stops looking like "the job never ran" (row 402).
 */
export const recordJobRun = async (rawJobId: string, run: JobRun): Promise<void> => {
  // The id a run lands under is the id a reader asks for. A job scheduled as `seller-ledger-repair`
  // that records under the name its caller passed leaves a key `getLastRunOfSchedule` never reads,
  // and the lookup then answers never_ran over a record that exists - the reassuring answer this
  // module exists to remove. Canonicalising here is the stronger half of the fix: with one writer,
  // there is no second spelling for a record to disagree with.
  const jobId = canonicalJobId(rawJobId);
  try {
    const value = JSON.stringify(run);
    await redis.sadd(RECORDED_KEY, jobId);
    await redis.set(lastKey(jobId), value);
    await redis.lpush(historyKey(jobId), value);
    await redis.ltrim(historyKey(jobId), 0, HISTORY_LENGTH - 1);
  } catch (error) {
    writeFailures += 1;
    const message = error instanceof Error ? error.message : String(error);
    lastWriteFailure = { at: new Date().toISOString(), jobId, error: message };
    console.error(`[job-runs] could not record the ${run.status.toLowerCase()} run of ${jobId}:`, error);
    await recordRunFailureInMongo(jobId, run, message);
  }
};

/**
 * The Redis record is the dashboard's only source, so a Redis outage is exactly
 * when the record has to live somewhere else. Mongo is the store the dashboard
 * already reads from, and an audit row is the shape that survives: the job, its
 * status and why the write was lost (row 402).
 *
 * A fallback that swallows its own failure would leave us where we started with
 * more code, so this one logs too.
 */


const recordRunFailureInMongo = async (jobId: string, run: JobRun, redisMessage: string): Promise<void> => {
  try {
    // Required here rather than imported at the top: every service imports this
    // module, and both of these build a PrismaClient at module load.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { writeAuditLog, safeAuditMetadata } = require("../audit/audit-log");
    await writeAuditLog({
      actorType: "system",
      action: "job.run_record_failed",
      targetType: "job",
      targetId: jobId,
      // Through the shared sanitiser, which is what keeps free text out of this
      // table: status and durationMs survive, the Redis message and the start
      // time are dropped and named in droppedKeys, so the row still says a Redis
      // error existed without carrying its text. The message itself stays in the
      // log above, where free text belongs.
      metadata: safeAuditMetadata({
        status: run.status,
        durationMs: run.durationMs,
        redisError: redisMessage,
        startedAt: run.startedAt,
      }),
    });
  } catch (fallbackError) {
    const message = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
    console.error(
      `[job-runs] the Mongo fallback for the ${run.status.toLowerCase()} run of ${jobId} failed too: ${message}`,
      fallbackError
    );
  }
};

export type JobRecordFailure = {
  jobId: string | null;
  at: string;
  status: string | null;
  // What the sanitiser refused to store. A row that says "redisError was
  // dropped" is still a row that says the record was lost.
  droppedKeys: string[];
};

export type JobRecordFailures = {
  rows: JobRecordFailure[];
  // A read that failed says so: an empty list and a broken query look the same
  // to whoever is reading the dashboard, and only one of them is good news.
  readError: string | null;
};

/**
 * The runs that could not be written to Redis, read back from the store they
 * fell back to. This is the half that makes the record visible: a row written
 * during an outage is worth nothing if nothing ever reads it (row 402).
 */
export const getJobRecordFailures = async (limit = 20): Promise<JobRecordFailures> => {
  try {
    // Required here for the same reason the write requires it here: every
    // service imports this module, and a top-level prisma import builds a
    // PrismaClient in processes that have no database.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { default: prisma } = require("../prisma");
    const rows = await prisma.audit_logs.findMany({
      where: { action: "job.run_record_failed" },
      orderBy: { createdAt: "desc" },
      take: limit,
      select: { targetId: true, createdAt: true, metadata: true },
    });
    return {
      rows: (rows ?? []).map((row: any) => {
        const metadata = (row?.metadata ?? {}) as Record<string, unknown>;
        return {
          jobId: row?.targetId ?? null,
          at: row?.createdAt instanceof Date ? row.createdAt.toISOString() : String(row?.createdAt ?? ""),
          status: typeof metadata.status === "string" ? metadata.status : null,
          droppedKeys: Array.isArray(metadata.droppedKeys) ? (metadata.droppedKeys as string[]) : [],
        };
      }),
      readError: null,
    };
  } catch (error) {
    return {
      rows: [],
      readError: error instanceof Error ? error.message : String(error),
    };
  }
};

/**
 * What the last run of a scheduled job is, told apart rather than collapsed into a null.
 *
 * `getLastJobRun` answers null for a key that is absent and for a read that threw, and
 * those are two different facts about a job: one is "it has never run", the other is "we
 * cannot see". A monitor written against the null goes green on a dead job, which is the
 * failure this type exists to prevent.
 */
export type JobRunLookup =
  | { state: "ran"; jobId: string; run: JobRun }
  | { state: "never_ran"; jobId: string }
  // Recorded a run before, and the key is gone now: the record was lost rather than never
  // written, and saying "never ran" over it would be a lie about a job that has worked.
  | { state: "record_missing"; jobId: string }
  | { state: "unreadable"; jobId: string; error: string };

/**
 * The last run of the job scheduled under `scheduleId`.
 *
 * Takes the name the schedule publishes and resolves it, so the name a monitor would guess
 * is the name the record lands under. Never throws: a Redis problem is its own state.
 */
export const getLastRunOfSchedule = async (scheduleId: string): Promise<JobRunLookup> => {
  const jobId = canonicalJobId(scheduleId);
  try {
    const raw = await redis.get(lastKey(jobId));
    if (raw) return { state: "ran", jobId, run: JSON.parse(raw) as JobRun };
    // The other half: a record written before the write side canonicalised, or by a caller that still
    // passes the schedule's own name, is under the spelling the schedule publishes. Reading only the
    // canonical key answered never_ran over it, which is the same lie one layer further out. Both
    // spellings are the same job, so both are read, and the answer still names the canonical id.
    const spelledAsScheduled = scheduleId !== jobId ? await redis.get(lastKey(scheduleId)) : null;
    if (spelledAsScheduled) return { state: "ran", jobId, run: JSON.parse(spelledAsScheduled) as JobRun };
    const recordedBefore =
      (await redis.sismember(RECORDED_KEY, jobId)) ||
      (scheduleId !== jobId ? await redis.sismember(RECORDED_KEY, scheduleId) : 0);
    return recordedBefore ? { state: "record_missing", jobId } : { state: "never_ran", jobId };
  } catch (error) {
    return {
      state: "unreadable",
      jobId,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

export const getLastJobRun = async (jobId: string): Promise<JobRun | null> => {
  try {
    const raw = await redis.get(lastKey(jobId));
    return raw ? (JSON.parse(raw) as JobRun) : null;
  } catch {
    return null;
  }
};

/**
 * Every key a job's history can be under, from whichever spelling the caller holds.
 *
 * The canonicaliser runs one way: it turns the schedule's `seller-ledger-repair` into the record's
 * `seller_ledger_repair`, and nothing turns it back - the hyphen it removed is gone. So a caller
 * holding the recorded id cannot reconstruct the schedule's spelling, and reading only the id it was
 * given plus the canonical form leaves every run written under the schedule's name invisible. That is
 * the same defect as the last-run lookup's, one layer out: a history whose completeness depends on
 * which key the caller happens to hold (row 2106).
 *
 * The registry is the only place that knows both spellings at once, so it is read here rather than
 * pushed onto the caller. A call site that passed both names would fix today's caller and reopen the
 * class for the next one; resolving it inside the read fixes it for every caller, including the ones
 * that do not know a second spelling exists.
 */
const historyKeysOf = async (jobId: string): Promise<string[]> => {
  const canonical = canonicalJobId(jobId);
  const keys = new Set<string>([canonical, jobId]);
  const fields = (await redis.hgetall(REGISTRY_KEY)) ?? {};
  for (const raw of Object.values(fields)) {
    let specs: JobSpec[];
    try {
      specs = JSON.parse(raw as string) as JobSpec[];
    } catch {
      continue;
    }
    for (const spec of Array.isArray(specs) ? specs : []) {
      if (!spec?.name) continue;
      if (canonicalJobId(spec.name) === canonical) keys.add(spec.name);
    }
  }
  return [...keys];
};

/**
 * A job's history, read the way its last run is read.
 *
 * `getLastRunOfSchedule` above reads both spellings of a job's name, because the same job is
 * scheduled hyphenated and recorded underscored and a record written under either is the same run.
 * This reader did not: it read one key, built from whatever the caller passed, so a caller holding
 * the registry's spelling found the row and read a key nothing writes - an empty history under a row
 * that displays a last run. Both keys are read now and the union is returned newest first, deduped on
 * the run's own facts, because the two keys can hold the same run after a write that predates the
 * canonicalising writer.
 *
 * The key set is resolved from the job itself - the id given, its canonical form, and any spelling
 * the registry publishes for the same job - rather than from what the caller happened to hold. A
 * caller holding the recorded id cannot name the schedule's spelling, so a read that took only its
 * argument plus the canonical form was complete only for the callers that held the right one.
 *
 * A throw is reported rather than collapsed into an empty list: `[]` means the job never ran, and a
 * Redis failure is not that. Callers that cannot tell the two apart say `0%` success over runs that
 * exist, which is the reassuring answer this module was built to remove.
 */
export const readJobHistory = async (jobId: string): Promise<JobHistoryRead> => {
  try {
    const keys = await historyKeysOf(jobId);
    const lists = await Promise.all(keys.map((key) => redis.lrange(historyKey(key), 0, HISTORY_LENGTH - 1)));
    const seen = new Set<string>();
    const runs: JobRun[] = [];
    for (const item of lists.flat()) {
      const run = JSON.parse(item) as JobRun;
      const identity = `${run.startedAt}|${run.durationMs}|${run.status}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      runs.push(run);
    }
    runs.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
    return { runs: runs.slice(0, HISTORY_LENGTH), readFailed: false };
  } catch {
    return { runs: [], readFailed: true };
  }
};

/** The history read, with the failure the empty list used to hide. */
export type JobHistoryRead = { runs: JobRun[]; readFailed: boolean };

export const getJobHistory = async (jobId: string): Promise<JobRun[]> => (await readJobHistory(jobId)).runs;

// A run in flight is activity, and the page has no other way to know: the run is
// only recorded when it finishes, so a job measured from its last completed run
// reads late while it is working. The mark is refreshed while the run is alive
// rather than given one fixed lifetime, because a fixed lifetime is wrong in both
// directions: too long and a process that dies mid-run keeps the row reading
// Running while the job is in fact gone; too short and a run that legitimately
// takes longer than the mark loses it and reads Overdue while it is still
// working. A heartbeat is right in both: the mark is refreshed every
// RUNNING_HEARTBEAT_CAP_MS or half the job's own interval, whichever is shorter,
// and it expires three refresh periods after its last one, so a dead run stops
// being believed within three minutes for every cadence in the tree - the
// two-minute job and the monthly one alike - while a long healthy run keeps
// refreshing for as long as it runs.
const runningKey = (jobId: string) => `cron:running:${jobId}`;
const RUNNING_HEARTBEAT_CAP_MS = 60_000;
const RUNNING_MARK_REFRESHES = 3;

/**
 * How often a run refreshes its mark, and how long a mark outlives its last
 * refresh. Half the job's own interval keeps a short cadence's mark tight; the
 * minute cap keeps a daily or monthly job's mark from being refreshed once a day
 * and hiding a dead run for a day.
 */
export const runningHeartbeatOf = (expression: string): { heartbeatMs: number; ttlSeconds: number } => {
  const cadence = jobCadenceOf(expression);
  const heartbeatMs = Math.max(
    1_000,
    Math.min(RUNNING_HEARTBEAT_CAP_MS, cadence ? Math.round(cadence.intervalMs / 2) : RUNNING_HEARTBEAT_CAP_MS),
  );
  return { heartbeatMs, ttlSeconds: Math.max(1, Math.ceil((heartbeatMs * RUNNING_MARK_REFRESHES) / 1000)) };
};

/** Marks a run as in flight. Never throws: a job must not fail on a dashboard mark. */
export const recordJobStart = async (
  jobId: string,
  startedAt: string,
  expression = "",
): Promise<void> => {
  try {
    const { ttlSeconds } = runningHeartbeatOf(expression);
    await redis.set(runningKey(jobId), startedAt, "EX", ttlSeconds);
  } catch {
    // The dashboard falls back to the last completed run, which is what it had.
  }
};

/** Refreshes the mark while the run is alive, so a slow run is not read as stopped. */
export const refreshJobStart = async (
  jobId: string,
  startedAt: string,
  expression = "",
): Promise<void> => {
  try {
    const current = await redis.get(runningKey(jobId));
    // Only its own mark: a newer tick's run is not this one's to keep alive.
    if (current !== startedAt) return;
    const { ttlSeconds } = runningHeartbeatOf(expression);
    await redis.set(runningKey(jobId), startedAt, "EX", ttlSeconds);
  } catch {
    // A failed refresh is not repaired here on purpose. Re-setting the key when
    // the read failed, or when it came back empty, would also write the mark back
    // for a run that has already finished and been cleared by clearJobStart - the
    // exact thing the equality check above exists to prevent. The cost of that
    // choice is one known case: if every write fails for longer than the mark's
    // life while the run is healthy (Redis refusing writes and serving reads, or
    // an event loop blocked past the TTL), the mark lapses and the row reads
    // Overdue until the run finishes and records itself. That is the failure this
    // heartbeat narrows, and it is better than a finished run held as Running.
  }
};

/**
 * Clears the mark this run wrote, and only that one: a newer tick's mark is left
 * alone, because deleting it would hide the run that is actually going.
 */
export const clearJobStart = async (jobId: string, startedAt: string): Promise<void> => {
  try {
    const current = await redis.get(runningKey(jobId));
    if (current === startedAt) {
      await redis.del(runningKey(jobId));
    }
  } catch {
    // It expires on its own.
  }
};

/** When the run in flight started, or null when nothing is running. */
export const getJobStartedAt = async (jobId: string): Promise<Date | null> => {
  try {
    const raw = await redis.get(runningKey(jobId));
    if (!raw) return null;
    const started = new Date(raw);
    return Number.isNaN(started.getTime()) ? null : started;
  } catch {
    return null;
  }
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// A job's own cadence, as a gap rather than a clock time. The gap is the same
// number in every timezone, which is why it is derived this way: a computed
// next-run instant is read on the dashboard's clock, the expression is read on
// the job's, and the two disagree by hours for a fixed-hour job in a named zone.
export type JobCadence = {
  // The gap between two runs of the expression.
  intervalMs: number;
  // How late a run may be before it means something went wrong.
  slackMs: number;
  // intervalMs + slackMs: the longest gap between recorded runs that is healthy.
  allowedGapMs: number;
};

// A run that overruns its cadence makes node-cron's noOverlap skip the tick that
// arrives during it, and a skipped tick leaves no record at all - so the record
// shows a gap longer than the cadence for a job that is perfectly healthy. Ten
// minutes covers that for every cadence in the tree (the shortest is two
// minutes) plus a process restart at the wrong moment, and it is the floor
// because below it a slow run and a stopped job look the same.
const SLACK_FLOOR_MS = 10 * MINUTE_MS;
// And no cadence gets more than an hour of slack: a daily job that stopped has
// to be visible within the hour after it should have run, not half a day later.
const SLACK_CAP_MS = HOUR_MS;

const stepOf = (field: string): number | null => {
  const match = /^\*\/(\d+)$/.exec(field);
  if (!match) return null;
  const step = Number(match[1]);
  return Number.isInteger(step) && step > 0 ? step : null;
};
const isEvery = (field: string) => field === "*";
const isFixed = (field: string) => /^\d+$/.test(field);
const isFixedWeekday = (field: string) => /^(\d|SUN|MON|TUE|WED|THU|FRI|SAT)$/i.test(field);

/**
 * The gap between two runs of a cron expression, or null when this does not
 * recognise it.
 *
 * Null is the answer that keeps the check honest: a guessed interval would
 * either alarm on a healthy job or hide a stopped one, so an expression shape
 * nobody has derived a cadence for gets no staleness claim at all. A case in
 * `tests/unit/job-run-staleness.spec.ts` reads every `scheduleJob` registration
 * in the tree, so a new shape fails there instead of going quiet here.
 *
 * Calendar gaps use the longest they can be, not the shortest: a fixed day of
 * the month is 31 days because 1 January to 1 February is, and a 28-day reading
 * would call every monthly job overdue each February.
 */
export const jobCadenceOf = (expression: string): JobCadence | null => {
  const fields = String(expression ?? "").trim().split(/\s+/);
  if (fields.length !== 5 || fields.some((field) => field === "")) return null;
  const [minute, hour, dom, month, dow] = fields;

  const intervalOf = (): number | null => {
    const minuteStep = stepOf(minute);
    if (minuteStep !== null && isEvery(hour) && isEvery(dom) && isEvery(month) && isEvery(dow)) {
      return minuteStep * MINUTE_MS;
    }
    if (isEvery(minute) && isEvery(hour) && isEvery(dom) && isEvery(month) && isEvery(dow)) {
      return MINUTE_MS;
    }
    if (!isFixed(minute)) return null;

    const hourStep = stepOf(hour);
    if (hourStep !== null && isEvery(dom) && isEvery(month) && isEvery(dow)) {
      return hourStep * HOUR_MS;
    }
    if (isEvery(hour) && isEvery(dom) && isEvery(month) && isEvery(dow)) return HOUR_MS;
    if (!isFixed(hour)) return null;

    // A fixed hour with both day fields wild is once a day, whatever the hour.
    if (isEvery(dom) && isEvery(month) && isEvery(dow)) return DAY_MS;
    if (isFixedWeekday(dow) && isEvery(dom) && isEvery(month)) return 7 * DAY_MS;
    const domStep = stepOf(dom);
    if (domStep !== null && isEvery(month) && isEvery(dow)) return domStep * DAY_MS;
    if (isFixed(dom) && isEvery(month) && isEvery(dow)) return 31 * DAY_MS;
    if (isFixed(dom) && isFixed(month) && isEvery(dow)) return 365 * DAY_MS;
    return null;
  };

  const intervalMs = intervalOf();
  if (intervalMs === null) return null;
  const slackMs = Math.min(SLACK_CAP_MS, Math.max(SLACK_FLOOR_MS, Math.round(intervalMs / 2)));
  return { intervalMs, slackMs, allowedGapMs: intervalMs + slackMs };
};

export type JobRunStaleness = {
  overdue: boolean;
  intervalMs: number | null;
  slackMs: number | null;
  // How far past the longest healthy gap the last run is, or null when it is not.
  overdueByMs: number | null;
};

/**
 * Whether a job's last recorded run is older than its own interval plus slack
 * (row 1387).
 *
 * A job that has never recorded a run is not overdue: that is the state the
 * dashboard already has a word for, and folding the two back together in the
 * other direction is the defect this exists to fix.
 */
export const jobRunOverdue = (input: {
  expression: string;
  lastStartedAt: Date | string | null | undefined;
  now?: Date;
}): JobRunStaleness => {
  const cadence = jobCadenceOf(input.expression);
  const none = { overdue: false, intervalMs: cadence?.intervalMs ?? null, slackMs: cadence?.slackMs ?? null, overdueByMs: null };
  if (!cadence || !input.lastStartedAt) return none;

  const started = input.lastStartedAt instanceof Date ? input.lastStartedAt : new Date(input.lastStartedAt);
  if (Number.isNaN(started.getTime())) return none;

  const now = input.now ?? new Date();
  const overdueByMs = now.getTime() - started.getTime() - cadence.allowedGapMs;
  return overdueByMs > 0
    ? { overdue: true, intervalMs: cadence.intervalMs, slackMs: cadence.slackMs, overdueByMs }
    : none;
};

export type JobSpec = {
  name: string;
  expression: string;
  // What the expression means in words, read by scheduleJob from the same call that
  // registered the cron (packages/libs/job-schedule-label). Null when the expression is a
  // shape that has no sentence yet, which the tree's own scan refuses.
  label?: string | null;
};

export type RegisteredJobEntry = {
  service: string;
  id: string;
  expression: string;
  // Null on a payload published by a build that did not carry labels yet: the page then
  // prints the expression rather than a sentence nobody wrote.
  label: string | null;
};

/**
 * Publishes what this service actually registered, so the admin dashboard lists
 * jobs from the registry the code uses rather than a list someone maintains by
 * hand. Rewritten on every boot: a job that stops being registered stops being
 * published, which is the point.
 */
export const publishJobRegistry = async (
  service: string,
  specs: JobSpec[],
): Promise<void> => {
  try {
    await redis.hset(REGISTRY_KEY, service, JSON.stringify(specs));
  } catch {
    // A dashboard that cannot be updated must never stop a service booting.
  }
};

/**
 * Every registered job, with the fact of a failed read kept beside it.
 *
 * The list is still `[]` on a throw, because a caller has to render something; what changes is
 * that the caller can tell an empty registry from a registry it could not read. `getJobRegistry`
 * below is this read with the failure dropped, which is right for a caller that treats an
 * unreadable registry as no registry - and wrong for the admin page, where it renders as
 * "No cron jobs found" over a fleet that is running (row 2104).
 */
export type JobRegistryRead = {
  entries: RegisteredJobEntry[];
  readFailed: boolean;
  error: string | null;
  // Services whose published field did not parse. Kept apart from `readFailed`: the read worked and
  // one service's payload did not, so the entries are a shorter fleet than the registry holds and
  // the caller can say which service is missing rather than that the registry could not be read.
  unparsed: string[];
};

export const readJobRegistry = async (): Promise<JobRegistryRead> => {
  try {
    const fields = (await redis.hgetall(REGISTRY_KEY)) ?? {};
    const out: RegisteredJobEntry[] = [];
    const unparsed: string[] = [];
    for (const [service, raw] of Object.entries(fields)) {
      let specs: JobSpec[] = [];
      try {
        specs = JSON.parse(raw as string) as JobSpec[];
      } catch {
        // Not a bare `continue`: a service whose field is corrupt drops every job it registers, and
        // a list that lost a service without saying so is the false all-clear this page exists to
        // prevent. The name goes up with the read, and it goes up as its own fact.
        unparsed.push(service);
        continue;
      }
      for (const spec of Array.isArray(specs) ? specs : []) {
        if (!spec?.name) continue;
        out.push({
          service,
          id: spec.name,
          expression: String(spec.expression ?? ""),
          label: typeof spec.label === "string" ? spec.label : null,
        });
      }
    }
    return { entries: out, readFailed: false, error: null, unparsed };
  } catch (error) {
    return {
      entries: [],
      readFailed: true,
      error: error instanceof Error ? error.message : String(error),
      unparsed: [],
    };
  }
};

/** Every registered job, across every service that has booted and published. */
export const getJobRegistry = async (): Promise<RegisteredJobEntry[]> =>
  (await readJobRegistry()).entries;

/** Ids that have recorded at least one run, registered or not. The read, with its failure kept. */
export type RecordedJobIdsRead = {
  ids: string[];
  readFailed: boolean;
  error: string | null;
};

export const readRecordedJobIds = async (): Promise<RecordedJobIdsRead> => {
  try {
    return { ids: await redis.smembers(RECORDED_KEY), readFailed: false, error: null };
  } catch (error) {
    return {
      ids: [],
      readFailed: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

/** Ids that have recorded at least one run, registered or not. */
export const getRecordedJobIds = async (): Promise<string[]> =>
  (await readRecordedJobIds()).ids;

/**
 * The two lists the cron page's rows are built from, read together, with the failure kept.
 *
 * Both reads are attempted even when one throws: a registry outage with a readable run index
 * still names every job that has ever run, and that is worth more than an empty page. What the
 * caller gets back says which read failed, so the page can answer "the list could not be read"
 * instead of "no cron jobs found" - the strongest false all-clear in the tree, on the page that
 * exists to show those jobs.
 */
export type CronJobSources = {
  registry: RegisteredJobEntry[];
  recorded: string[];
  readError: string | null;
  // Services whose published field did not parse. Deliberately NOT folded into `readError`: that
  // field means a read failed, and this one means a read worked and one service's payload did not.
  // A caller that merged them told a route "the list could not be read" about rows it was holding.
  unparsed: string[];
};

export const readCronJobSources = async (): Promise<CronJobSources> => {
  const [registry, recorded] = await Promise.all([readJobRegistry(), readRecordedJobIds()]);
  const failures = [
    registry.readFailed ? `the job registry could not be read (${registry.error ?? "unknown error"})` : null,
    recorded.readFailed ? `the recorded-run index could not be read (${recorded.error ?? "unknown error"})` : null,
  ].filter(Boolean);
  return {
    registry: registry.entries,
    recorded: recorded.ids,
    // Only reads that failed. A service whose entry did not parse is reported in `unparsed`, because
    // folding it in here made a route answer "the list could not be read" about the rows it held.
    readError: failures.length ? failures.join("; ") : null,
    unparsed: registry.unparsed,
  };
};
