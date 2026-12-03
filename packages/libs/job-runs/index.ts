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

/**
 * Remembers how a scheduled job ran so the admin dashboard can show it.
 * Jobs run in different services, so the record lives in Redis. It never
 * throws: a Redis problem must not break the job itself.
 */
export const recordJobRun = async (jobId: string, run: JobRun): Promise<void> => {
  try {
    const value = JSON.stringify(run);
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
