// One door for message reads, and proof that the door is the only one.
//
// The scan in tests/support/message-read-scan.ts, both directions: it has to
// catch the shapes that caused row 119 - a findMany, and a full-row read with no
// select - and it must not catch a read that names the fields it uses, or a green
// scan here would mean nothing.
//
// The tree half is what makes "a fifth read cannot forget it" a fact rather than
// an intention: a new message read added to this service fails here unless it
// goes through apps/chatting-service/src/message-read.ts.
import fs from "fs";
import path from "path";
import { findUnscopedMessageReads } from "../support/message-read-scan";

const scan = (source: string) => findUnscopedMessageReads(source).map((found) => found.call);

describe("it flags a message read that goes around the one door", () => {
  it("a findMany, even one that selects nothing", () => {
    expect(scan(`db.message.findMany({ where: { conversationId } });`)).toEqual(["findMany"]);
  });

  it("a full-row findUnique", () => {
    expect(scan(`db.message.findUnique({ where: { id } });`)).toEqual(["findUnique"]);
  });

  it("a full-row findFirst", () => {
    expect(scan(`db.message.findFirst({ where: { conversationId } });`)).toEqual(["findFirst"]);
  });

  it("an update that answers with the whole row", () => {
    expect(scan(`db.message.update({ where: { id }, data: { deletedAt: new Date() } });`)).toEqual(["update"]);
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

  it("a count, which deserializes no field", () => {
    expect(scan(`db.message.count({ where: { conversationId } });`)).toEqual([]);
  });

  it("a different model", () => {
    expect(scan(`db.conversationGroup.findMany({ where: {} });`)).toEqual([]);
  });
});

describe("the tree", () => {
  it("has no message read outside message-read.ts", () => {
    const root = path.resolve(__dirname, "../..");
    const service = path.join(root, "apps/chatting-service/src");
    const walk = (dir: string, out: string[] = []) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (entry.name.endsWith(".ts")) out.push(full);
      }
      return out;
    };

    const found = walk(service)
      .filter((file) => path.basename(file) !== "message-read.ts")
      .flatMap((file) =>
        findUnscopedMessageReads(fs.readFileSync(file, "utf8")).map(
          (unscoped) => `${path.relative(root, file)}:${unscoped.line} ${unscoped.call} ${unscoped.text}`,
        ),
      );

    expect(found).toEqual([]);
  });

  it("finds the door itself, so a clean tree is not an empty one", () => {
    const door = path.resolve(__dirname, "../../apps/chatting-service/src/message-read.ts");
    expect(findUnscopedMessageReads(fs.readFileSync(door, "utf8")).map((found) => found.call)).toContain("findMany");
  });
});
