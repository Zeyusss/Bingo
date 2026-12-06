import redis from "../redis";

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
export const recordJobRun = async (jobId: string, run: JobRun): Promise<void> => {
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

export const getLastJobRun = async (jobId: string): Promise<JobRun | null> => {
  try {
    const raw = await redis.get(lastKey(jobId));
    return raw ? (JSON.parse(raw) as JobRun) : null;
  } catch {
    return null;
  }
};

export const getJobHistory = async (jobId: string): Promise<JobRun[]> => {
  try {
    const items = await redis.lrange(historyKey(jobId), 0, HISTORY_LENGTH - 1);
    return items.map((item) => JSON.parse(item) as JobRun);
  } catch {
    return [];
  }
};

export type JobSpec = { name: string; expression: string };

export type RegisteredJobEntry = {
  service: string;
  id: string;
  expression: string;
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

/** Every registered job, across every service that has booted and published. */
export const getJobRegistry = async (): Promise<RegisteredJobEntry[]> => {
  try {
    const fields = (await redis.hgetall(REGISTRY_KEY)) ?? {};
    const out: RegisteredJobEntry[] = [];
    for (const [service, raw] of Object.entries(fields)) {
      let specs: JobSpec[] = [];
      try {
        specs = JSON.parse(raw as string) as JobSpec[];
      } catch {
        continue;
      }
      for (const spec of Array.isArray(specs) ? specs : []) {
        if (!spec?.name) continue;
        out.push({ service, id: spec.name, expression: String(spec.expression ?? "") });
      }
    }
    return out;
  } catch {
    return [];
  }
};

/** Ids that have recorded at least one run, registered or not. */
export const getRecordedJobIds = async (): Promise<string[]> => {
  try {
    return await redis.smembers(RECORDED_KEY);
  } catch {
    return [];
  }
};
