// The copy a dropped chat message leaves behind, and the sweep that ends it.
//
// The drop path used to keep one log line and nothing else, so the payload was gone and a
// message the pipeline could not store could not be re-sent - "did the buyer message the
// seller" had no answer. Zeyad decided on 2026-12-12 to keep a copy, with a 30-day retention
// that sweeps itself. This module is that copy and that sweep, and nothing else: the breaker
// that stops a run of drops is already in chat-message.consumer.ts and is not touched here.
//
// Three rules this module is built on, each one a defect it would otherwise reintroduce:
//
// - Writing the copy is best-effort but never silent. A dead-letter write that fails must not
//   fail the batch - the message is already lost and failing the batch would lose the rest of
//   it - but a swallowed catch is the same silence this row exists to remove, so a failure
//   leaves a log line and a Failed job-run record.
// - expiresAt is computed when the row is written. A retention computed at sweep time stops
//   counting while the sweep is broken, and a broken sweep is the case being designed for.
//   The sweep is also the only thing that enforces it: there is no TTL index, so a copy lives
//   until the next sweep - up to about an hour past its thirty days. Nothing reads this collection
//   but the sweep, so the exposure in that hour is storage rather than disclosure.
// - The sweep reports whether it could look, not only what it found. "Found nothing" and
//   "could not look" are the same number and different facts.
import { Prisma } from "@prisma/client";
import prisma from "@packages/libs/prisma";
import { recordJobRun } from "@packages/libs/job-runs";

export const DEAD_LETTER_RETENTION_DAYS = 30;
export const DEAD_LETTER_JOB_ID = "chat_dead_letter_sweep";
export const DEAD_LETTER_WRITE_JOB_ID = "chat_dead_letter_write";

const DAY_MS = 24 * 60 * 60 * 1000;

/** When a row dropped at `droppedAt` stops being kept. */
export const deadLetterExpiry = (droppedAt: Date): Date =>
  new Date(droppedAt.getTime() + DEAD_LETTER_RETENTION_DAYS * DAY_MS);

/**
 * The message fields this store reads. Declared here rather than imported from the consumer,
 * because the store must not depend on the consumer's internals - the consumer's BufferedMessage
 * and its Partial satisfy this structurally, so the dependency runs one way only.
 *
 * It is partial because the drop path also keeps a message that failed validation: the object it
 * could not accept is exactly the thing worth keeping.
 */
export type DeadLetterMessage = Partial<{
  conversationId: string;
  senderId: string;
  senderType: string;
  content: string;
  createdAt: string;
  clientMessageId: string;
}>;

export type DeadLetterInput = {
  topic: string;
  partition: number;
  offset: string;
  message?: DeadLetterMessage | null;
  /** The bytes as they arrived, when they could not be parsed into a message at all. */
  raw?: string;
  errorName: string;
  errorCode: string;
  errorText: string;
};

export type DeadLetterWriteResult = { written: boolean; error?: string };

/**
 * Keep the copy. Never throws: the caller is in a drop path, where throwing would take the
 * rest of the batch with it. A failure is logged and recorded as a Failed run of its own job,
 * because a copy nobody knows was not written is the silence this module exists to end.
 */
export const writeDeadLetter = async (
  input: DeadLetterInput,
  droppedAt: Date = new Date(),
): Promise<DeadLetterWriteResult> => {
  // Prisma's Json column takes InputJsonValue, not a plain record - the same cast the product and
  // order services use for their Json columns. Without it the project type-check reds here while a
  // `tsc -p apps/chatting-service/tsconfig.json` says nothing, because that file is a solution file
  // with no files and compiles nothing.
  const payload: Prisma.InputJsonValue = input.message
    ? (input.message as unknown as Prisma.InputJsonObject)
    : { raw: input.raw ?? null };
  try {
    await prisma.chat_dead_letter.create({
      data: {
        topic: input.topic,
        partition: input.partition,
        offset: input.offset,
        clientMessageId: input.message?.clientMessageId ?? null,
        conversationId: input.message?.conversationId ?? null,
        messageCreatedAt: input.message?.createdAt ?? null,
        payload,
        errorName: input.errorName,
        errorCode: input.errorCode,
        errorText: input.errorText,
        droppedAt,
        expiresAt: deadLetterExpiry(droppedAt),
      },
    });
    return { written: true };
  } catch (error) {
    const text = String((error as Error)?.message ?? error);
    console.error(
      `chat-dead-letter: could not keep a copy of the message at ${input.topic}/${input.partition}@${input.offset}:`,
      error,
    );
    // The record is the second half of "never silent", and it is allowed to fail: job-runs keeps
    // its own write-failure counter for exactly this, and a record that threw here would take the
    // batch down for the bookkeeping of a copy that was already lost.
    try {
      await recordJobRun(DEAD_LETTER_WRITE_JOB_ID, {
        status: "Failed",
        startedAt: droppedAt.toISOString(),
        durationMs: 0,
        error: text,
        details: { topic: input.topic, partition: input.partition, offset: input.offset },
      });
    } catch (recordError) {
      console.error("chat-dead-letter: could not record the failed copy either:", recordError);
    }
    return { written: false, error: text };
  }
};

export type DeadLetterSweepResult = {
  /** False when the read or the delete failed: the sweep could not look, so it knows nothing. */
  looked: boolean;
  deleted: number;
  cutoff: string;
  error?: string;
};

/** Delete every copy whose 30 days are up. The delete is one statement; what separates "deleted
 *  nothing" from "could not look" is the catch, which returns looked: false rather than a zero. */
export const sweepDeadLetters = async (now: Date = new Date()): Promise<DeadLetterSweepResult> => {
  const cutoff = now.toISOString();
  try {
    const { count } = await prisma.chat_dead_letter.deleteMany({
      where: { expiresAt: { lt: now } },
    });
    return { looked: true, deleted: count, cutoff };
  } catch (error) {
    return {
      looked: false,
      deleted: 0,
      cutoff,
      error: String((error as Error)?.message ?? error),
    };
  }
};

/** What the sweep records: Failed when it could not look, Success with the count when it could. */
export const deadLetterSweepRunOutcome = (
  result: DeadLetterSweepResult,
): { status: "Success" | "Failed"; error?: string; details: Record<string, unknown> } =>
  result.looked
    ? { status: "Success", details: { deleted: result.deleted, cutoff: result.cutoff } }
    : {
        status: "Failed",
        error: result.error ?? "the sweep could not read the dead-letter",
        details: { cutoff: result.cutoff },
      };
