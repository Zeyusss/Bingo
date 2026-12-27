import type { Server } from "http";
import cron, { type ScheduledTask } from "node-cron";
import { flushLogs } from "@packages/libs/logs/send-logs";
import { clearJobStart, recordJobStart, refreshJobStart, runningHeartbeatOf } from "@packages/libs/job-runs";
import { describeSchedule } from "@packages/libs/job-schedule-label";

// How long a deploy gives in-flight work to finish before the process exits.
//
// A container is killed at its grace period whatever this says (30s by default
// in Kubernetes), so the drain, the teardown and the log flush have to fit
// inside it. 20s of drain, 3s of teardown and 3s of flush is 26s, which leaves
// about 4s of slack for a slow SIGTERM delivery, and it is longer than the
// longest request the gateway allows through it: the webhook leash is 25s at the
// gateway but the handler behind it spends at most about 18s (two Stripe calls
// at a 4s timeout with one retry).
const DEFAULT_DRAIN_MS = 20_000;
const LOG_FLUSH_MS = 3_000;
const POLL_MS = 50;

type RegisteredJob = {
  task?: ScheduledTask;
  running: number;
  expression: string;
  // The expression in words, read at the moment the cron was registered with the zone it was
  // registered on. Kept beside the expression rather than in the dashboard's own table, so the
  // sentence a reader sees is about the schedule this process is actually running.
  label: string | null;
};

// Every cron this process owns, by name, with how many of its runs are in
// flight. Filled by scheduleJob, which every job file uses instead of calling
// cron.schedule directly.
const jobs = new Map<string, RegisteredJob>();

/**
 * True when the expression fixes which hour of the day it runs at, so the clock it
 * is read on decides when the job runs. An every-third-hour step in the hour field
 * counts: that is three specific hours a day, not every hour. A cadence - an
 * every-quarter-hour step, or a pinned minute with a wildcard hour - does not.
 *
 * Deliberately the same rule as fixedHour() in scripts/check-job-timezones.js,
 * which enforces it over the source tree from the CLI. Two expressions of one
 * rule drift, and the drift is invisible until the day they disagree about a job
 * that matters, so a test asserts the two agree on every registration in the
 * tree rather than trusting this comment.
 */
export const fixesAnHour = (expression: string): boolean => {
  const fields = expression.trim().split(/\s+/);
  if (fields.length < 5) return false;
  const hour = fields[1];
  return (
    /^\d+$/.test(hour) ||
    /^\d+(,\d+)+$/.test(hour) ||
    /^\d+-\d+$/.test(hour) ||
    /^\*\/\d+$/.test(hour)
  );
};

/**
 * Registers a cron and remembers it, so shutdown can stop the schedule and tell
 * whether a run was still going. Use this instead of cron.schedule.
 *
 * `noOverlap` is on by default: a tick that arrives while this process is still
 * running the same job is skipped instead of starting a second run beside it.
 * That is per process and nothing more. Three replicas each skip their own
 * overlapping ticks and still run the job three times, so the cross-replica
 * guarantee rests on the claim in `cron-lock`, not on this.
 *
 * The wrapper around the handler is what makes "a job was running when SIGTERM
 * arrived" knowable. node-cron's own isBusy() reports its state machine, which
 * stop() flips to 'stopped' even while an execution is still in flight, so it
 * cannot answer that question after the schedules are stopped.
 */
// A named clock is not the same as a clock this process knows. "local" is a
// truthy string, so the presence test below passes it. What happens then is not
// a silent wrong hour: node-cron builds its TimeMatcher inside start(), which
// constructs Intl.DateTimeFormat with that zone and throws RangeError. So the
// value of this predicate is that the failure arrives here, at registration,
// naming the job, the variable and what to change, instead of as Intl's bare
// "Invalid time zone specified: local" with no indication of which job wrote it.
// The same predicate runs in scripts/check-job-timezones.js over the source, so
// the two halves agree on what a named clock is.
export const namesARealZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone.trim() });
    return true;
  } catch {
    return false;
  }
};

export const scheduleJob = (
  name: string,
  expression: string,
  handler: (context?: unknown) => unknown,
  options: { timezone?: string; noOverlap?: boolean } = {},
): ScheduledTask => {
  // A job scheduled at a fixed hour runs on whatever clock node-cron reads the
  // expression in, which is the process timezone: the container's, which nothing
  // in this repo pins. Naming the zone is the only thing that records the intent,
  // and the scan in scripts/check-job-timezones.js can only read a literal in the
  // source - it cannot see a cron passed as a constant, which is exactly the case
  // this throw is here for. Fail at registration, not at 3am on the wrong hour.
  if (fixesAnHour(expression) && !options.timezone) {
    throw new Error(
      `scheduleJob("${name}") runs at a fixed hour on an unnamed clock: ${expression}. ` +
        'Pass the clock as the fourth argument, { timezone: "UTC" } or the zone the job is meant to run on. ' +
        'node-cron reads the expression in the process timezone, which is the container\'s and nothing here pins it, ' +
        'so without it the hour is whatever the base image happens to be set to. ' +
        "scripts/check-job-timezones.js enforces the same rule over the source tree.",
    );
  }

  // Trimmed before it is checked and before it is passed on: " Africa/Cairo " is
  // the zone the developer meant, and node-cron and Intl both reject the padding
  // itself, so an untrimmed check would be green here and fatal at boot. Trim
  // also strips a newline and a non-breaking space, which is the benign
  // direction: those pass here and register, and a zone written in source as the
  // escape "\n" is a scan offender while the runtime accepts the real character,
  // so the disagreement costs a false CI failure on working code and never a boot
  // on a zone CI passed.
  //
  // The test is whether a zone was supplied, not whether the trimmed string is
  // truthy: `{ timezone: "   " }` trims to "", and a truthiness test would skip
  // the guard and leave node-cron to throw its bare RangeError at start().
  const zone = options.timezone?.trim();
  if (options.timezone !== undefined && !namesARealZone(zone ?? "")) {
    throw new Error(
      `scheduleJob("${name}") names a clock this process does not know: ${
        zone ? zone : options.timezone === "" ? "an empty string" : "no zone"
      }. ` +
        'Pass an IANA zone name such as "UTC" or "Africa/Cairo"; a value Intl rejects is not a clock, ' +
        "and node-cron would fail at start() with its own message rather than naming this job.",
    );
  }

  const job: RegisteredJob = { running: 0, expression, label: describeSchedule(expression, zone) };

  const tracked = async (context?: unknown) => {
    job.running += 1;
    // Published so the cron dashboard can tell a run that is working from a job
    // that stopped: the run itself is only recorded when it finishes, and a slow
    // run measured from the last completed one reads late while it is fine
    // (row 1387). Not awaited: a Redis hiccup must not delay the job. The mark is
    // refreshed for as long as the run is alive, so it survives a run longer than
    // its own interval and stops being believed within about three minutes of a
    // process dying, whichever cadence the job runs on.
    const startedAt = new Date().toISOString();
    const { heartbeatMs } = runningHeartbeatOf(expression);
    void recordJobStart(name, startedAt, expression);
    const heartbeat = setInterval(() => {
      void refreshJobStart(name, startedAt, expression);
    }, heartbeatMs);
    // The heartbeat must never be the reason a shutting-down process stays up.
    heartbeat.unref?.();
    try {
      return await handler(context);
    } finally {
      clearInterval(heartbeat);
      job.running = Math.max(0, job.running - 1);
      void clearJobStart(name, startedAt);
    }
  };

  const task = cron.schedule(expression, tracked, {
    ...options,
    timezone: zone,
    name,
    noOverlap: options.noOverlap ?? true,
  });
  job.task = task;
  jobs.set(name, job);
  return task;
};

/** The names of the jobs this process is running right now. */
export const runningJobs = (): string[] =>
  [...jobs.entries()].filter(([, job]) => job.running > 0).map(([name]) => name);

/** Names of every job registered in this process, for tests and diagnostics. */
export const registeredJobs = (): string[] => [...jobs.keys()];

/**
 * Every job this process has registered, with the schedule it runs on and what that
 * schedule means in words. Both are kept from the same call that registered the cron, so
 * neither can say something the cron does not - the dashboard prints this label instead of
 * keeping its own copy of the sentence (row 1457's map, which nothing compared).
 */
export const registeredJobSpecs = (): { name: string; expression: string; label: string | null }[] =>
  [...jobs.entries()].map(([name, job]) => ({
    name,
    expression: job.expression,
    label: job.label,
  }));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const withTimeout = async (promise: Promise<unknown>, ms: number): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const readDrainMs = (): number => {
  const raw = process.env.SHUTDOWN_DRAIN_MS;
  if (!raw) return DEFAULT_DRAIN_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_DRAIN_MS;
};

export type ShutdownOptions = {
  /** For the log lines only. */
  service: string;
  /** The HTTP server to stop accepting on and drain. */
  server?: Server;
  /** Overrides SHUTDOWN_DRAIN_MS and the default. */
  drainMs?: number;
  /**
   * Closes long-lived sockets that a server close does not end (chat and the
   * admin log stream). Called after the listener stops accepting, before the
   * drain: an open socket would otherwise hold the server open for its whole
   * lifetime and every deploy would end in a timeout.
   */
  closeSockets?: () => void;
  /** Extra teardown after the drain, before the log flush (a Kafka consumer). */
  onDrained?: () => Promise<void> | void;
};

/**
 * One shutdown sequence for every service, installed from its main.ts.
 *
 *   1. stop taking new work: cron schedules, then the listener, then idle
 *      keep-alive sockets and any long-lived WebSockets
 *   2. drain what is in flight, requests and job runs, bounded by drainMs
 *   3. flush the log producer, bounded
 *   4. exit 0 only if every step finished; 1 if the drain timed out, a job was
 *      abandoned, the teardown or the log flush hit its bound, or either threw
 *
 * Before this existed a shared library's SIGTERM handler called process.exit(0)
 * the moment it ran: in-flight requests were reset, a running cron was cut
 * mid-write, and the exit code said everything was fine. The handler now lives
 * here, and this module owns the exit.
 */
// One install per process. Two installs would register two handler pairs with
// two independent flags, so one signal would start two drains at once and the
// exit code would come from whichever finished first - a clean 0 masking a
// drain that was still running.
let installed = false;

export const installGracefulShutdown = (options: ShutdownOptions): void => {
  if (installed) {
    console.error(
      `[${options.service}] installGracefulShutdown was already called in this process; ignoring the second install`,
    );
    return;
  }
  installed = true;

  const service = options.service;
  const drainMs = options.drainMs ?? readDrainMs();
  let shuttingDown = false;

  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      console.error(`[${service}] ${signal} during shutdown: exiting now`);
      process.exit(1);
    }
    shuttingDown = true;

    const started = Date.now();
    console.log(`[${service}] ${signal}: draining for up to ${drainMs}ms`);

    // 1. Stop taking new work. Schedules first, so no tick starts while the
    //    drain runs; then the listener, which stops accepting connections the
    //    moment close() is called; then the sockets close() cannot end on its
    //    own.
    for (const [name, job] of jobs) {
      try {
        job.task?.stop();
      } catch (error) {
        console.error(`[${service}] could not stop job ${name}:`, error);
      }
    }

    let serverClosed = options.server === undefined || !options.server.listening;
    if (options.server && options.server.listening) {
      options.server.close(() => {
        serverClosed = true;
      });
      // Keep-alive connections with no request in flight would otherwise hold
      // the server open until their own timeout.
      options.server.closeIdleConnections?.();
    }

    try {
      options.closeSockets?.();
    } catch (error) {
      console.error(`[${service}] could not close open sockets:`, error);
    }

    // 2. Drain. Requests and job runs share one deadline, because the container
    //    only gives us one.
    const deadline = started + drainMs;
    while (Date.now() < deadline) {
      if (serverClosed && runningJobs().length === 0) break;
      await sleep(POLL_MS);
    }

    const abandoned = runningJobs();
    for (const name of abandoned) {
      console.error(
        `[${service}] job ${name} was still running at the drain deadline (${drainMs}ms): abandoning it`,
      );
    }
    if (!serverClosed) {
      console.error(
        `[${service}] the HTTP server still had open connections at the drain deadline (${drainMs}ms)`,
      );
    }

    // 3. Teardown and log flush, each bounded so a hung client cannot keep the
    //    process alive past its grace period.
    let teardownFinished = true;
    if (options.onDrained) {
      try {
        const stopped = await withTimeout(Promise.resolve(options.onDrained()), LOG_FLUSH_MS);
        if (!stopped) {
          teardownFinished = false;
          console.error(`[${service}] extra teardown did not finish within ${LOG_FLUSH_MS}ms`);
        }
      } catch (error) {
        teardownFinished = false;
        console.error(`[${service}] extra teardown failed:`, error);
      }
    }

    let flushFinished = true;
    try {
      const flushed = await withTimeout(flushLogs(), LOG_FLUSH_MS);
      if (!flushed) {
        flushFinished = false;
        console.error(`[${service}] the log producer did not flush within ${LOG_FLUSH_MS}ms`);
      }
    } catch (error) {
      flushFinished = false;
      console.error(`[${service}] the log producer failed to flush:`, error);
    }

    // 4. The exit code tells the truth. "Clean" is every step having finished:
    //    a drain that timed out, a job walked away from, a teardown that hit its
    //    bound (kafka-service's consumer.disconnect, logger-service's stop) or a
    //    log flush that did not complete. A teardown that never ran is exactly
    //    the kind of thing a 0 hides, and it is the step that commits a batch.
    const clean = serverClosed && abandoned.length === 0 && teardownFinished && flushFinished;
    console.log(
      `[${service}] shutdown ${clean ? "complete" : "incomplete"} in ${Date.now() - started}ms (exit ${clean ? 0 : 1})`,
    );
    process.exit(clean ? 0 : 1);
  };

  // on(), not once(): a second signal has to reach the guard above and exit at
  // once, instead of queueing a second shutdown behind the first.
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
};
