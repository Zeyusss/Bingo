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
// ... to 'String'". Every conversation in the page is lost with it: the four
// reads in apps/chatting-service answer 500 with a message naming the fault (code RECORD_UNREADABLE)
// through the shared error middleware and both inboxes render their empty state over threads that
// exist, and apps/admin-service's chat list and thread view fail on the same row in the same
// collection. 500 and not 400: the row is broken, not the request.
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
// this one module, so no read can be added that selects content through Prisma
// and takes the page down with it (tests/unit/message-read-single-door.spec.ts is
// what makes that true rather than intended). It lives in packages/libs because
// two services read this collection and the second one cannot import the first
// one's source: apps/chatting-service and apps/admin-service.
//
// A row is never dropped and never silently blanked: a body that is not text is
// returned as null, which both inboxes already render as "This message can't be
// shown" (packages/utils/message-content.ts, the render half of this row), and
// the message id is logged, because otherwise the integrity problem this is a
// consequence of stays invisible to everyone downstream of the read.
//
// One window this does not close is stated rather than hidden. A row deleted
// between the typed read and the raw read has no document left to read, so its
// body cannot be read and the row comes back as null with its id in
// `unavailable`. A list that quotes it then says "This message can't be shown"
// for that one request instead of telling the reader to start a conversation
// they are already in, and the next request no longer sees the row at all. It
// takes a delete inside those two queries, it costs one list line for one
// request, and it heals; reading the body first and the row afterwards would
// move the same window rather than close it.

/** A message row as these services return it: `content` is text or null. */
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
  /**
   * The ids the raw read did not answer for: the row was there for the typed
   * read and gone by the time the body was read. Its body cannot be read, which
   * is not the same as a thread with nothing in it.
   */
  unavailable: Set<string>;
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
    // A document without an _id is not a message row; skipping it leaves its
    // typed row looking deleted, which the caller already handles.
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
 * The only way these services read message rows.
 *
 * Every row the query matches comes back, in the query's order. A stored body
 * that is not text is returned as null and logged with its id; a row that is
 * gone by the time its body is read is returned as null and reported in
 * `unavailable`. Nothing else about the row changes.
 */
export const readMessages = async (args: MessageReadArgs): Promise<MessageRead> => {
  // `omit` and not a hand-written `select`: a field added to the schema later is
  // still read, and only the one field that can hold any BSON value is left out.
  // Prisma deserializes the selection, which is why leaving it out is what makes
  // a poisoned row readable at all.
  const rows = await prisma.message.findMany({ ...args, omit: { content: true } });
  if (rows.length === 0) return { rows: [], coerced: new Set(), unavailable: new Set() };

  const stored = await storedContentById(rows.map((row) => row.id));

  const coerced = new Set<string>();
  const unavailable = new Set<string>();
  const merged = rows.map((row) => {
    // The typed read saw this row and the raw read did not: it was deleted in
    // between. There is no body to read and no honest way to call the thread
    // empty, so the row stays with a null body and is reported separately.
    if (!stored.has(row.id)) {
      unavailable.add(row.id);
      console.error(
        `[message-read] message ${row.id} in conversation ${row.conversationId} was in the typed read and not in the raw read: ` +
          "the row was deleted between the two. Returning null for it and keeping the row.",
      );
      return { ...row, content: null };
    }
    const { content, coerced: wasCoerced } = coerceContent(stored.get(row.id));
    if (!wasCoerced) return { ...row, content };
    coerced.add(row.id);
    console.error(
      `[message-read] message ${row.id} in conversation ${row.conversationId} stores a body that is not text ` +
        `(${Array.isArray(stored.get(row.id)) ? "array" : typeof stored.get(row.id)}). Returning null for it and keeping the row.`,
    );
    return { ...row, content: null };
  });

  return { rows: merged, coerced, unavailable };
};

/**
 * The one row a unique key names, read through the same door.
 *
 * A single-row read is still a message read: it selects a body, so it goes
 * through `readMessages` and takes the first row, and its `content` comes from
 * the raw document like every other read here. Nothing outside this module
 * reads the message model.
 */
export type MessageReadUniqueArgs = Omit<MessageReadArgs, "where"> & {
  where: Prisma.messageWhereUniqueInput;
};

// A unique read is written with a compound-unique input, and `findMany` does not
// take one: its `where` is field filters only. Handing the input straight to
// `readMessages` threw PrismaClientValidationError ("Unknown argument
// conversationId_clientMessageId") for every call, and because the caller sat
// inside a catch that a batch loop awaited, one such call stopped a partition.
// tsc could not see it: the call into `readMessages` was cast (`as
// MessageReadArgs`), so the wrong shape was only wrong at runtime. The cast is
// gone - the translation below is what lets the call type-check without one -
// and it lives here, where the door decides what a read means, so the next
// caller cannot reintroduce it.
//
// `message` has one compound unique - [conversationId, clientMessageId], which
// Prisma names `conversationId_clientMessageId`.
// tests/unit/message-unique-read-shape.spec.ts reads the schema and fails if a
// second one is added that this does not translate.
type CompoundUniqueWhere = {
  conversationId_clientMessageId?: { conversationId?: string; clientMessageId?: string };
};

// A compound-unique input names one row only when it carries every field of the
// key. Given one of the two, the translation below would have dropped the other
// and answered with the first message in that conversation - a wrong row
// returned as if it were the right one, which is worse than an error because the
// caller has no way to notice. The type already requires both fields, so a typed
// caller cannot write this; the door is the place that decides what a read
// means, so it refuses here rather than trusting the type it was handed.
export class MessageReadValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MessageReadValidationError";
  }
}

const COMPOUND_KEY_FIELDS = ["conversationId", "clientMessageId"] as const;

const uniqueWhereToFilter = (
  where: Prisma.messageWhereUniqueInput,
): Prisma.messageWhereInput => {
  const { conversationId_clientMessageId, ...rest } = where as
    Prisma.messageWhereUniqueInput & CompoundUniqueWhere;
  if (!conversationId_clientMessageId) return rest as Prisma.messageWhereInput;

  const missing = COMPOUND_KEY_FIELDS.filter((field) => {
    const value = conversationId_clientMessageId[field];
    return typeof value !== "string" || value.length === 0;
  });
  if (missing.length > 0) {
    throw new MessageReadValidationError(
      `readMessage: conversationId_clientMessageId needs ${COMPOUND_KEY_FIELDS.join(" and ")}, ` +
        `and was given ${COMPOUND_KEY_FIELDS.length - missing.length} of them ` +
        `(missing ${missing.join(" and ")}). A partial compound key is not a filter: ` +
        "it would match every message in the conversation and return the first one.",
    );
  }

  return {
    ...(rest as Prisma.messageWhereInput),
    ...conversationId_clientMessageId,
  } as Prisma.messageWhereInput;
};

export const readMessage = async (args: MessageReadUniqueArgs): Promise<MessageRow | undefined> => {
  // No cast on this call. The cast that used to be here (`as MessageReadArgs`)
  // is what let a unique-input `where` reach `findMany` with tsc satisfied, so
  // the object below has to type-check as a findMany read on its own: a
  // `MessageReadArgs` `where` is `messageWhereInput`, and that is what the
  // translation returns.
  const { rows } = await readMessages({
    ...args,
    where: uniqueWhereToFilter(args.where),
    take: 1,
  });
  return rows[0];
};

const NOTHING_SAID = "Say something to start a conversation";

/**
 * The one line an inbox list shows for a conversation.
 *
 * A coerced body is not "nothing said yet": the thread has messages, and telling
 * the reader to start the conversation is false about their own data. It says
 * what the open thread says for the same row instead, and so does a row whose
 * body could not be read because the row was deleted mid-read.
 */
export const conversationPreview = (
  read: MessageRead,
  row: { id: string; content: string | null } | undefined,
): string => {
  if (!row) return NOTHING_SAID;
  if (typeof row.content === "string" && row.content !== "") return row.content;
  if (read.coerced.has(row.id) || read.unavailable.has(row.id)) return UNSHOWABLE;
  return NOTHING_SAID;
};
