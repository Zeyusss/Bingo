// Finds a message read that goes around message-read.ts.
//
// Prisma deserializes the fields it selects, so a message row whose stored
// `content` is not text makes a read that asks for `content` throw P2023 - and
// with it the whole page, the whole thread, or the whole inbox. Row 119 was that
// defect. apps/chatting-service/src/message-read.ts is the one door every read of
// message rows goes through, and it never selects `content` through Prisma.
//
// Two shapes are reported:
//
//   - any `.message.findMany(...)`, which is the shape that lost a page;
//   - any other full-row message read or write - findFirst, findUnique,
//     findFirstOrThrow, update, upsert - whose arguments do not name a `select`.
//     Those are deserialized the same way, and a `select` of the fields the
//     caller uses is what keeps `content` out of it.
//
// A read that selects only what it needs is not reported: websocket.ts looks a
// message up by its idempotency key and wants `{ id }`, which is right.
export type UnscopedMessageRead = { line: number; call: string; text: string };

const PATTERN = /\.message\.(findMany|findFirst|findUnique|findFirstOrThrow|update|upsert)\s*\(/g;

// The argument text of a call, from the opening parenthesis to its match. Quotes
// are skipped so a `)` or `(` inside a string cannot end the call early.
const argumentText = (source: string, from: number): string => {
  let depth = 1;
  let quote: string | null = null;
  for (let index = from; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (character === "\\") index += 1;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      continue;
    }
    if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(from, index);
    }
  }
  return source.slice(from);
};

export const findUnscopedMessageReads = (source: string): UnscopedMessageRead[] => {
  const found: UnscopedMessageRead[] = [];
  PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PATTERN.exec(source))) {
    const method = match[1];
    const args = argumentText(source, match.index + match[0].length);
    const line = source.slice(0, match.index).split("\n").length;
    const selects = /\bselect\s*:/.test(args);
    if (method === "findMany" || !selects) {
      found.push({ line, call: method, text: source.split("\n")[line - 1]?.trim() ?? "" });
    }
  }
  return found;
};
