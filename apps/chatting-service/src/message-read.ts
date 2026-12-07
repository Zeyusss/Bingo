import prisma from "@packages/libs/prisma";
import type { Prisma } from "@prisma/client";
import { UNSHOWABLE } from "@packages/utils/message-content";

// Row 119, the read half.
//
// A message row can hold a `content` that is not text. Both writers refuse one -
// the socket's checkMessageShape answers message_not_text, the Kafka consumer's
// isValidMessage drops it as malformed - so a row like that arrives by a raw
// write or from before either check existed. Prisma cannot read it: `content` is
// String? in the schema, and the engine deserializes the document before any
// client code sees it, so a single row with `content: { a: 1 }` makes
// `message.findMany` throw P2023 "Inconsistent column data: Failed to convert
// ... to 'String'". Every conversation in the page is lost with it, the four
// reads below answer 400 "Invalid id." through the shared error middleware, and
// both inboxes render their empty state over threads that exist.
//
// Measured on this tree against a real mongod, one poisoned row among three:
//
//   message.findMany(...)                      P2023
//   message.findMany({ ..., omit: { content }})  the three rows, no error
//   message.findMany(...) through a result extension   P2023, the compute never runs
//   message.findMany(...) through a query extension    P2023 after the middleware
//   message.findRaw / message.aggregateRaw     the documents, content as stored
//
// So a mapper placed after `findMany` cannot help: the throw happens inside it.
// What works is not asking the typed read for the field that can hold anything,
// and taking `content` from the raw document instead - the two steps below, in
// this one place, so no read can be added that selects content through Prisma
// and takes the page down with it (tests/unit/message-read-single-door.spec.ts
// is what makes that true rather than intended).
//
// A row is never dropped and never silently blanked: a body that is not text is
// returned as null, which both inboxes already render as "This message can't be
// shown" (packages/utils/message-content.ts, the render half of this row), and
// the message id is logged, because otherwise the integrity problem this is a
// consequence of stays invisible to everyone downstream of the read.

/** A message row as this service returns it: `content` is text or null. */
export type MessageRow = Omit<Prisma.messageGetPayload<object>, "content"> & {
  content: string | null;
};

/** The arguments a read may pass. `select`/`omit` are the module's to decide. */
export type MessageReadArgs = Omit<Prisma.messageFindManyArgs, "select" | "omit">;

export type MessageRead = {
  /** Every row the query matched, in its order, with `content` coerced. */
  rows: MessageRow[];
  /** The ids whose stored body was not text, so a caller can say so truthfully. */
  coerced: Set<string>;
};

const isOid = (value: unknown): string | null => {
  const oid = (value as { $oid?: unknown } | null)?.$oid;
  return typeof oid === "string" && oid.length > 0 ? oid : null;
};

// The stored body, by message id, read straight from the document. `$project`
// keeps the answer to two fields per row; the page itself is at most a few dozen
// rows, and the query is by _id.
const storedContentById = async (ids: string[]): Promise<Map<string, unknown>> => {
  const answer = await prisma.message.aggregateRaw({
    pipeline: [
      { $match: { _id: { $in: ids.map((id) => ({ $oid: id })) } } },
      { $project: { _id: 1, content: 1 } },
    ],
  });

  // An empty result is the only non-list answer that is a fact about the data.
  // Anything else is a malformed reply, and reading it as "no bodies" would
  // return a page of blank messages with a 200 - the failure this whole module
  // exists to stop - so it throws instead.
  if (answer === null || answer === undefined) return new Map();
  if (!Array.isArray(answer)) {
    throw new Error(
      `message read: the database answered with ${JSON.stringify(answer)} rather than a list of documents`,
    );
  }

  const content = new Map<string, unknown>();
  for (const document of answer as Array<Record<string, unknown>>) {
    const id = isOid(document?._id);
    // A document without an _id is not a message row; skipping it is safe only
    // because the merge below treats a row with no entry as having no body.
    if (id) content.set(id, document.content);
  }
  return content;
};

const coerceContent = (value: unknown): { content: string | null; coerced: boolean } => {
  if (typeof value === "string") return { content: value, coerced: false };
  // null is a message with no body - an image-only row, a system line - and is
  // what the schema allows. Anything else is the integrity hole.
  if (value === null || value === undefined) return { content: null, coerced: false };
  return { content: null, coerced: true };
};

/**
 * The only way this service reads message rows.
 *
 * Every row the query matches comes back, in the query's order. A stored body
 * that is not text is returned as null and logged with its id; nothing else
 * about the row changes.
 */
export const readMessages = async (args: MessageReadArgs): Promise<MessageRead> => {
  // `omit` and not a hand-written `select`: a field added to the schema later is
  // still read, and only the one field that can hold any BSON value is left out.
  // Prisma deserializes the selection, which is why leaving it out is what makes
  // a poisoned row readable at all.
  const rows = await prisma.message.findMany({ ...args, omit: { content: true } });
  if (rows.length === 0) return { rows: [], coerced: new Set() };

  const stored = await storedContentById(rows.map((row) => row.id));

  const coerced = new Set<string>();
  const merged = rows.map((row) => {
    const { content, coerced: wasCoerced } = coerceContent(stored.get(row.id));
    if (!wasCoerced) return { ...row, content };
    coerced.add(row.id);
    console.error(
      `[chatting-service] message read: message ${row.id} in conversation ${row.conversationId} stores a body that is not text ` +
        `(${Array.isArray(stored.get(row.id)) ? "array" : typeof stored.get(row.id)}). Returning null for it and keeping the row.`,
    );
    return { ...row, content: null };
  });

  return { rows: merged, coerced };
};

const NOTHING_SAID = "Say something to start a conversation";

/**
 * The one line an inbox list shows for a conversation.
 *
 * A coerced body is not "nothing said yet": the thread has messages, and telling
 * the reader to start the conversation is false about their own data. It says
 * what the open thread says for the same row instead.
 */
export const conversationPreview = (
  read: MessageRead,
  row: { id: string; content: string | null } | undefined,
): string => {
  if (!row) return NOTHING_SAID;
  if (typeof row.content === "string" && row.content !== "") return row.content;
  if (read.coerced.has(row.id)) return UNSHOWABLE;
  return NOTHING_SAID;
};
