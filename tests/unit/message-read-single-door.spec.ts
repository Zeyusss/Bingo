// One door for message reads, and proof that the door is the only one.
//
// The scan in tests/support/message-read-scan.ts, both directions: it has to
// catch the shapes that caused row 119 - a multi-row read, and a read whose
// select asks for `content` - and it must not catch a read that names the other
// fields it uses, or a green scan here would mean nothing.
//
// The tree half is what makes "a fifth read cannot forget it" a fact rather than
// an intention: a new message read added to any service fails here unless it
// goes through packages/libs/message-read.ts, and the aliasing forms the text
// scan cannot follow are checked separately so the scan's limits stay limits
// rather than holes nobody looked at.
import fs from "fs";
import path from "path";
import { findMessageModelAliases, findUnscopedMessageReads } from "../support/message-read-scan";

const scan = (source: string) => findUnscopedMessageReads(source).map((found) => found.call);
const aliases = (source: string) => findMessageModelAliases(source).map((found) => found.form);

describe("it flags a message read that goes around the one door", () => {
  it("a findMany, even one that selects a single field", () => {
    expect(scan(`db.message.findMany({ where: { conversationId } });`)).toEqual(["findMany"]);
    expect(scan(`db.message.findMany({ where: { conversationId }, select: { id: true } });`)).toEqual(["findMany"]);
  });

  it("a full-row findUnique", () => {
    expect(scan(`db.message.findUnique({ where: { id } });`)).toEqual(["findUnique"]);
  });

  it("a full-row findFirst", () => {
    expect(scan(`db.message.findFirst({ where: { conversationId } });`)).toEqual(["findFirst"]);
  });

  it("a findFirst whose select asks for the field that can hold anything", () => {
    // The hole the first rule left: the presence of a `select` key was read as
    // safety, so this passed the scan and still threw P2023 at runtime.
    expect(scan(`db.message.findFirst({ where: { conversationId }, select: { content: true } });`)).toEqual([
      "findFirst",
    ]);
  });

  it("a select that names content alongside the fields it uses", () => {
    expect(
      scan(`db.message.findUnique({ where: { id }, select: { id: true, content: true, senderId: true } });`),
    ).toEqual(["findUnique"]);
  });

  it("an update that answers with the whole row", () => {
    expect(scan(`db.message.update({ where: { id }, data: { deletedAt: new Date() } });`)).toEqual(["update"]);
  });

  it("an update whose select asks for content", () => {
    expect(scan(`db.message.update({ where: { id }, select: { content: true }, data: { deletedAt: new Date() } });`)).toEqual([
      "update",
    ]);
  });

  it("a read whose select is a variable, not a field list", () => {
    expect(scan(`db.message.findUnique({ where: { id }, select });`)).toEqual(["findUnique"]);
  });

  it("a call split over several lines, by its first line", () => {
    expect(scan(`db.message.findMany({\n  where: { conversationId },\n});`)).toEqual(["findMany"]);
  });
});

describe("it does not flag what is right", () => {
  it("a findFirst that names the field it wants", () => {
    expect(scan(`db.message.findFirst({ where: { conversationId, clientMessageId }, select: { id: true } });`)).toEqual(
      [],
    );
  });

  it("a findUnique that names its fields", () => {
    expect(scan(`db.message.findUnique({ where: { id }, select: { id: true, senderId: true } });`)).toEqual([]);
  });

  it("an update that names the field it wants back", () => {
    expect(scan(`db.message.update({ where: { id }, select: { id: true }, data: { deletedAt: new Date() } });`)).toEqual(
      [],
    );
  });

  it("a read that omits the field instead of selecting around it", () => {
    expect(scan(`db.message.findFirst({ where: { id }, omit: { content: true } });`)).toEqual([]);
  });

  it("a count, which deserializes no field", () => {
    expect(scan(`db.message.count({ where: { conversationId } });`)).toEqual([]);
  });

  it("a different model", () => {
    expect(scan(`db.conversationGroup.findMany({ where: {} });`)).toEqual([]);
  });
});

describe("the aliasing forms the scan cannot follow", () => {
  // Pinned as facts about the scan, not as safe code: each of these reads the
  // message collection with content in it, and findUnscopedMessageReads sees
  // none of them. That is why findMessageModelAliases exists and why the tree
  // test below runs both.
  const invisible = [
    `const m = prisma.message;\nawait m.findMany({ where: { conversationId } });`,
    `await prisma["message"].findMany({ where: { conversationId } });`,
    `const { message } = prisma;\nawait message.findMany({ where: { conversationId } });`,
    `const { findMany } = prisma.message;\nawait findMany({ where: { conversationId } });`,
  ];

  it("passes the read scan, which is the limit being stated", () => {
    for (const source of invisible) expect(scan(source)).toEqual([]);
  });

  it("is caught by the alias scan instead", () => {
    expect(aliases(invisible[0])).toEqual(["const m = prisma.message"]);
    expect(aliases(invisible[1])).toEqual(['prisma["message"]']);
    expect(aliases(invisible[2])).toEqual(["const { message } = prisma"]);
    expect(aliases(invisible[3])).toEqual(["const { findMany } = prisma.message"]);
  });

  it("does not fire on the door's own calls", () => {
    expect(aliases(`await prisma.message.findMany({ where });`)).toEqual([]);
    expect(aliases(`await prisma.message.aggregateRaw({ pipeline });`)).toEqual([]);
  });
});

describe("the tree", () => {
  const root = path.resolve(__dirname, "../..");
  const door = path.join(root, "packages/libs/message-read.ts");

  const walk = (dir: string, out: string[] = []) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (entry.name.endsWith(".ts")) out.push(full);
    }
    return out;
  };

  const sources = () =>
    fs
      .readdirSync(path.join(root, "apps"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        const src = path.join(root, "apps", entry.name, "src");
        return fs.existsSync(src) ? walk(src) : [];
      })
      .filter((file) => file !== door);

  it("has no message read outside the one door, in any service", () => {
    const found = sources().flatMap((file) =>
      findUnscopedMessageReads(fs.readFileSync(file, "utf8")).map(
        (unscoped) => `${path.relative(root, file)}:${unscoped.line} ${unscoped.call} ${unscoped.text}`,
      ),
    );

    expect(found).toEqual([]);
  });

  it("has no message model behind another name, in any service", () => {
    const found = sources().flatMap((file) =>
      findMessageModelAliases(fs.readFileSync(file, "utf8")).map(
        (alias) => `${path.relative(root, file)}:${alias.line} ${alias.form} ${alias.text}`,
      ),
    );

    expect(found).toEqual([]);
  });

  it("walks every service that reads the message collection", () => {
    // Not decoration: the scan used to walk apps/chatting-service/src alone, and
    // admin-service had the same defect in the same collection the whole time.
    const walked = sources().map((file) => path.relative(root, file));
    expect(walked.some((file) => file.startsWith("apps/admin-service/src/"))).toBe(true);
    expect(walked.some((file) => file.startsWith("apps/chatting-service/src/"))).toBe(true);
    expect(walked).not.toContain("packages/libs/message-read.ts");
  });

  it("finds the door itself, so a clean tree is not an empty one", () => {
    expect(findUnscopedMessageReads(fs.readFileSync(door, "utf8")).map((found) => found.call)).toContain("findMany");
  });
});
