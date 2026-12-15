// No socket is built straight from an environment variable.
//
// The chat providers learned this the hard way (#1783): `new WebSocket(process.env.X!)`
// with the variable unset builds a socket against the string "undefined", which
// fails, closes, and takes the reconnect path - and the admin log stream still did
// exactly that. Its socket threw inside a try/catch, so the page logged "Failed to
// connect" and scheduled another attempt in five seconds for as long as it was open:
// a build with no NEXT_PUBLIC_SOCKET_URI looked like a logger that would not come
// back, and nothing on the page said the address was missing.
//
// Two things are pinned. The source scan below catches the direct form - a `new
// WebSocket(process.env.X)` - and nothing more: an indirection (`const rawUrl =
// process.env.X!; new WebSocket(rawUrl)`) passes it, so it is a tripwire for the
// shape that has actually been written here twice, not proof that every socket is
// guarded. The evidence that the guard is load-bearing is behavioural and lives in
// tests/unit/log-viewer-socket-lifecycle.spec.tsx: the page opens no socket and
// schedules no retry when the address is unset, which is a case a string scan cannot
// see, because a scan cannot see a guard that has lost its early return.
import fs from "fs";
import path from "path";

import { socketUrl, chatSocketUrl } from "../../packages/utils/socket-retry";

const ROOT = path.resolve(__dirname, "../..");
const APPS = path.join(ROOT, "apps");
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const SKIP = new Set(["node_modules", ".next", "dist", "build", "coverage"]);

const sourceFiles = (dir: string, found: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, found);
    else if (SOURCE.test(entry.name)) found.push(full);
  }
  return found;
};

const LOGGERS = path.join(APPS, "admin-ui/src/app/dashboard/loggers/page.tsx");

describe("a socket is never built from a raw environment read", () => {
  it("finds no app source that hands process.env to the WebSocket constructor", () => {
    const offenders = sourceFiles(APPS)
      .filter((file) => /new WebSocket\(\s*process\.env/.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(ROOT, file));
    expect(offenders).toEqual([]);
  });

  it("sends the admin log stream through the shared guard, and says so when there is nothing to connect to", () => {
    const source = fs.readFileSync(LOGGERS, "utf8");
    expect(source).toMatch(/import\s*\{[^}]*socketUrl[^}]*\}\s*from\s*"packages\/utils\/socket-retry"/);
    expect(source).toContain("socketUrl(process.env.NEXT_PUBLIC_SOCKET_URI)");
    expect(source).toContain("setSocketUnavailable(true)");
    expect(source).toContain("Not configured");
  });
});

describe("the guard itself", () => {
  it("returns null for an unset, empty or non-socket value", () => {
    expect(socketUrl(undefined)).toBeNull();
    expect(socketUrl(null)).toBeNull();
    expect(socketUrl("   ")).toBeNull();
    expect(socketUrl("http://logs.test")).toBeNull();
    expect(socketUrl("not a url")).toBeNull();
  });

  it("returns the address it was given when it is one a browser can open", () => {
    expect(socketUrl("ws://localhost:6008")).toBe("ws://localhost:6008");
    expect(socketUrl("wss://logs.example.com")).toBe("wss://logs.example.com");
  });

  it("is one implementation, under the name the chat providers still use", () => {
    expect(chatSocketUrl).toBe(socketUrl);
  });
});
