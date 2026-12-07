// Finds a message read that goes around packages/libs/message-read.ts.
//
// Prisma deserializes the fields it selects, so a message row whose stored
// `content` is not text makes a read that asks for `content` throw P2023 - and
// with it the whole page, the whole thread, or the whole inbox. Row 119 was that
// defect. packages/libs/message-read.ts is the one door every read of message
// rows goes through, and it never selects `content` through Prisma.
//
// What is reported:
//
//   - any `.message.findMany(...)`, whatever it selects: a multi-row read has to
//     go through the door, because a row it cannot deserialize costs the page;
//   - any other message read or write - findFirst, findUnique,
//     findFirstOrThrow, update, upsert - whose arguments do not prove that
//     `content` is left out. A `select` that names the fields the caller uses is
//     that proof; a `select` that names `content` is not. The first version of
//     this rule treated the presence of a `select` key as safe, so
//     findFirst({ select: { content: true } }) passed the scan and still threw
//     P2023 at runtime. `omit: { content: true }` is the other form that proves
//     it.
//
// Known limits, stated rather than papered over. This is a text scan, so it sees
// only the literal form `prisma.message.<method>(`:
//
//   const m = prisma.message;            m.findMany(...)
//   prisma["message"].findMany(...)
//   const { message } = prisma;          message.findMany(...)
//   const { findMany } = prisma.message; findMany(...)
//
// are all invisible to findUnscopedMessageReads. The first three are also how a
// reviewer got a read past the earlier version of this scan, so
// findMessageModelAliases below looks for those forms and the tree test fails on
// one of them; a model name chosen at runtime (prisma[model]) stays beyond both,
// and so does a read built inside another module and called here.
export type UnscopedMessageRead = { line: number; call: string; text: string };
export type MessageModelAlias = { line: number; form: string; text: string };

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

// The object literal after `key:` in the argument text, braces included, or null
// when the value is not an object literal this scan can read (a variable, a
// shorthand, a spread). Braces inside strings are not tracked: a select or omit
// object holds field names and booleans, not prose.
const objectAfter = (args: string, key: string): string | null => {
  const found = new RegExp(`\\b${key}\\s*:`).exec(args);
  if (!found) return null;
  let index = found.index + found[0].length;
  while (index < args.length && /\s/.test(args[index])) index += 1;
  if (args[index] !== "{") return null;

  let depth = 0;
  for (let cursor = index; cursor < args.length; cursor += 1) {
    if (args[cursor] === "{") depth += 1;
    else if (args[cursor] === "}") {
      depth -= 1;
      if (depth === 0) return args.slice(index, cursor + 1);
    }
  }
  return null;
};

// Whether these arguments prove `content` is not selected. `omit` of content
// does; a `select` that does not name content does. A select that names it is
// the defect whatever value it gives, and a select the scan cannot read (a
// variable) proves nothing.
const leavesContentOut = (args: string): boolean => {
  const omit = objectAfter(args, "omit");
  if (omit && /\bcontent\s*:\s*true\b/.test(omit)) return true;

  const select = objectAfter(args, "select");
  if (!select) return false;
  return !/\bcontent\b/.test(select);
};

export const findUnscopedMessageReads = (source: string): UnscopedMessageRead[] => {
  const found: UnscopedMessageRead[] = [];
  PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PATTERN.exec(source))) {
    const method = match[1];
    const args = argumentText(source, match.index + match[0].length);
    const line = source.slice(0, match.index).split("\n").length;
    const text = source.split("\n")[line - 1]?.trim() ?? "";
    if (method === "findMany" || !leavesContentOut(args)) {
      found.push({ line, call: method, text });
    }
  }
  return found;
};

// The forms that put the message model, or one of its methods, behind another
// name. Each is a way past findUnscopedMessageReads, and each is a shape the
// tree can be held to not having.
const ALIASES: Array<{ form: string; pattern: RegExp }> = [
  { form: 'prisma["message"]', pattern: /prisma\s*\[\s*["'`]message["'`]\s*\]/g },
  {
    form: "const { message } = prisma",
    pattern: /\b(?:const|let|var)\s*\{[^}]*\bmessage\b[^}]*\}\s*=\s*prisma\b/g,
  },
  {
    form: "const m = prisma.message",
    pattern: /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*prisma\.message\s*(?:;|,|\)|\n|$)/g,
  },
  {
    form: "const { findMany } = prisma.message",
    pattern:
      /\b(?:const|let|var)\s*\{[^}]*\b(?:findMany|findFirst|findUnique|findFirstOrThrow|update|upsert)\b[^}]*\}\s*=\s*prisma\.message\b/g,
  },
];

export const findMessageModelAliases = (source: string): MessageModelAlias[] => {
  const found: MessageModelAlias[] = [];
  for (const { form, pattern } of ALIASES) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source))) {
      const line = source.slice(0, match.index).split("\n").length;
      found.push({ line, form, text: source.split("\n")[line - 1]?.trim() ?? "" });
    }
  }
  return found;
};
