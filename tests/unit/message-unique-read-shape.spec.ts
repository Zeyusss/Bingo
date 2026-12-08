// #1020: the door's unique read threw on every call.
//
// `readMessage` handed a compound-unique input (`conversationId_clientMessageId`)
// straight to `prisma.message.findMany`, whose `where` takes field filters only,
// so the engine answered "Unknown argument conversationId_clientMessageId" at
// runtime. tsc could not see it: the arguments are a cast. The one caller sat
// inside a catch that a Kafka batch loop awaited, so the throw stopped a
// partition.
//
// The double below is not a stand-in for the door - it is the engine's rule about
// `where`, enforced. A key that is not a field filter of the message model fails
// here the way it failed in production, which is the only reason the cases below
// can fail at all. A double that accepted any `where` would have stayed green
// through the regression.

const findMany = jest.fn();
const aggregateRaw = jest.fn();

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    message: {
      findMany: (...args: any[]) => findMany(...args),
      aggregateRaw: (...args: any[]) => aggregateRaw(...args),
    },
  },
}));

import { readFileSync } from "fs";
import { join } from "path";
import { readMessage } from "@packages/libs/message-read";

const row = {
  id: "m1",
  conversationId: "c1",
  clientMessageId: "k1",
  senderId: "u1",
  senderType: "user",
  createdAt: new Date("2026-12-07T09:00:00.000Z"),
};

const messageModel = (): string => {
  const schema = readFileSync(join(__dirname, "../../prisma/schema.prisma"), "utf8");
  const model = schema.split(/^model message \{/m)[1]?.split(/^\}/m)[0];
  if (!model) throw new Error("prisma/schema.prisma has no `model message`; this suite reads it for the field list");
  return model;
};

const messageFields = (): string[] =>
  [...messageModel().matchAll(/^\s{2}([A-Za-z_][A-Za-z0-9_]*)\s+\S/gm)].map((match) => match[1]);

const compoundUniques = (): string[][] =>
  [...messageModel().matchAll(/@@unique\(\[([^\]]+)\]\)/g)].map((match) =>
    match[1].split(",").map((field) => field.trim()),
  );

beforeEach(() => {
  findMany.mockReset();
  aggregateRaw.mockReset();
  const fields = new Set([...messageFields(), "AND", "OR", "NOT"]);
  findMany.mockImplementation(async (args: any) => {
    for (const key of Object.keys(args?.where ?? {})) {
      if (!fields.has(key)) {
        const error: any = new Error(`Unknown argument \`${key}\` in prisma.message.findMany()`);
        error.name = "PrismaClientValidationError";
        throw error;
      }
    }
    return [row];
  });
  aggregateRaw.mockImplementation(async () => [{ _id: { $oid: row.id }, content: "hello" }]);
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

it("answers a compound-unique read instead of throwing on it", async () => {
  const found = await readMessage({
    where: { conversationId_clientMessageId: { conversationId: "c1", clientMessageId: "k1" } },
  });

  expect(found).toMatchObject({ id: "m1", conversationId: "c1", content: "hello" });
  // The shape the engine accepts, and the one the single-door invariant needs:
  // `content` is never in the typed selection.
  expect(findMany).toHaveBeenCalledWith({
    where: { conversationId: "c1", clientMessageId: "k1" },
    take: 1,
    omit: { content: true },
  });
});

it("leaves a plain-field where as it was written", async () => {
  await readMessage({ where: { id: "m1" } });

  expect(findMany).toHaveBeenCalledWith({ where: { id: "m1" }, take: 1, omit: { content: true } });
});

it("refuses a compound key carrying only one of its fields", async () => {
  // The measured case: { conversationId_clientMessageId: { conversationId } }
  // used to degrade into a plain conversation filter and answer with the first
  // message in that conversation - a wrong row returned as if it were the right
  // one. The type already forbids the input, so this is the door refusing it,
  // not a caller being fixed.
  await expect(
    readMessage({ where: { conversationId_clientMessageId: { conversationId: "c1" } } as any }),
  ).rejects.toMatchObject({ name: "MessageReadValidationError" });

  // Refused before any query: nothing was read, so nothing could be returned.
  expect(findMany).not.toHaveBeenCalled();
});

it("names the field that is missing, so the refusal can be acted on", async () => {
  await expect(
    readMessage({
      where: { conversationId_clientMessageId: { clientMessageId: "k1" } } as any,
    }),
  ).rejects.toThrow(/missing conversationId/);

  await expect(
    readMessage({ where: { conversationId_clientMessageId: { conversationId: "" } } as any }),
  ).rejects.toThrow(/missing conversationId and clientMessageId/);
});

it("translates every compound unique the message model has", async () => {
  const uniques = compoundUniques();
  expect(uniques.length).toBeGreaterThan(0);

  for (const fields of uniques) {
    findMany.mockClear();
    const key = fields.join("_");
    const value = Object.fromEntries(fields.map((field) => [field, `${field}-value`]));

    // An untranslated key reaches findMany and the double rejects it, which is
    // the failure this case exists for: a second @@unique added to the model
    // cannot go quietly wrong the way this one did.
    await expect(readMessage({ where: { [key]: value } as any })).resolves.toBeDefined();
    expect(findMany).toHaveBeenCalledWith({ where: value, take: 1, omit: { content: true } });
  }
});
