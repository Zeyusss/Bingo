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

/**
 * Remembers how a scheduled job ran so the admin dashboard can show it.
 * Jobs run in different services, so the record lives in Redis. It never
 * throws: a Redis problem must not break the job itself.
 */
export const recordJobRun = async (jobId: string, run: JobRun): Promise<void> => {
  try {
    const value = JSON.stringify(run);
    await redis.sadd(RECORDED_KEY, jobId);
    await redis.set(lastKey(jobId), value);
    await redis.lpush(historyKey(jobId), value);
    await redis.ltrim(historyKey(jobId), 0, HISTORY_LENGTH - 1);
  } catch {
    // ignore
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
