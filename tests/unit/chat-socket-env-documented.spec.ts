// The chat socket URL a build bakes in, checked against the file that build reads.
//
// Next loads a `.env` from the directory it runs in - the app's, not the
// repository root's - so the value a storefront is built with is the one in
// `apps/<app>/.env.example`, which is the file DEPLOY.md tells a deploy to copy.
// It was blank there while the only value in the tree sat in the root example,
// which neither app reads: a stack built from the examples opened no socket on
// every page visit, and the guard from #1783 turned that into a permanent "chat
// is unavailable" rather than a connection.
//
// Three things are pinned. The apps that read the chat name are the two whose
// examples carry it, so a third app that starts reading it reds here until its
// own example is filled. The name each provider reads is the name its example
// defines, read from the provider rather than written out here, so a rename in
// the code reds this until the example follows. And the value is a socket URL a
// browser can open, not merely a non-empty string.
import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");
const APPS = path.join(ROOT, "apps");
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const SKIP = new Set(["node_modules", ".next", "dist", "build", "coverage"]);

const readText = (file: string) => fs.readFileSync(file, "utf8");

const sourceFiles = (dir: string, found: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, found);
    else if (SOURCE.test(entry.name)) found.push(full);
  }
  return found;
};

// The name a provider hands to the socket-URL guard, taken from its own source.
const nameReadBy = (file: string): string | undefined =>
  readText(file).match(/chatSocketUrl\(\s*process\.env\.([A-Za-z0-9_]+)\s*\)/)?.[1];

const appsReadingChat = (): string[] =>
  fs
    .readdirSync(APPS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((app) =>
      sourceFiles(path.join(APPS, app)).some((file) => readText(file).includes("NEXT_PUBLIC_CHATTING_wEBSOCKET_URI")),
    )
    .sort();

// `NAME=value` on a line of its own, not commented out.
const exampleValue = (app: string, name: string): string | undefined => {
  const file = path.join(APPS, app, ".env.example");
  if (!fs.existsSync(file)) return undefined;
  const line = readText(file)
    .split(/\r?\n/)
    .find((candidate) => candidate.trim().startsWith(`${name}=`));
  return line === undefined ? undefined : line.slice(line.indexOf("=") + 1).trim();
};

describe("the chat socket URL the apps are built with", () => {
  it("is read by exactly the storefront and the seller dashboard", () => {
    expect(appsReadingChat()).toEqual(["seller-ui", "user-ui"]);
  });

  it.each(appsReadingChat())("%s documents the name it reads, with a socket URL", (app) => {
    const provider = sourceFiles(path.join(APPS, app)).find((file) =>
      readText(file).includes("chatSocketUrl("),
    );
    expect(provider).toBeDefined();

    const name = nameReadBy(provider as string);
    expect(name).toBe("NEXT_PUBLIC_CHATTING_wEBSOCKET_URI");

    const value = exampleValue(app, name as string);
    expect(value).toBeDefined();
    expect(value).not.toBe("");
    expect(value).toMatch(/^wss?:\/\/\S+$/);
  });

  it("names the variable in the deploy doc, where a deploy reads it", () => {
    const entry = readText(path.join(ROOT, "DEPLOY.md"))
      .split(/\r?\n/)
      .find((line) => line.trim().startsWith("- `NEXT_PUBLIC_CHATTING_wEBSOCKET_URI`"));
    expect(entry).toBeDefined();
    expect(entry).toContain("user-ui");
    expect(entry).toContain("seller-ui");
  });
});
