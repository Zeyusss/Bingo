// The browser check's noise list, held in front of a test (row 510).
//
// The list decides what the UI job may ignore. It stayed red for weeks because
// one refusal produces two strings - a console line and the Next development
// overlay that console error opens - and only the console one was masked, so the
// mask looked finished while the job kept failing. The list is now a module with
// no imports, and this spec is what a widened mask has to face.
//
// Row 1335 added the overlay form. REAL_OVERLAY below is the verbatim line the browser
// check printed for it in CI run 48256773968 (PR #1159): one physical line, 635
// characters, no newline, with the log's timestamp stripped. It is a capture, not a
// reconstruction. Its shape is what the mask has to carry: "Console Error" glued onto
// "[LogViewer]" with no space or colon, the resolved socket text once in the overlay's
// own message, and the same line running on into the source frame, where the
// component's code is printed with its interpolation unresolved.
import fs from "fs";
import path from "path";
import { NOISE_HAYSTACK, isBlocking, isNoise, summaryLine } from "../../tests/ui/noise";

const CONSOLE_FORM =
  "console: [LogViewer] WebSocket error: url=ws://localhost:4000 readyState=3";

it("masks the console form of the log-stream refusal", () => {
  expect(isNoise(CONSOLE_FORM)).toBe(true);
});

// The run's summary line, which used to count `error || issues.length` and print "44 of 77
// with errors or issues" on a green run: a number that reads as a failure count, moves when
// nothing changed, and tells a reader nothing about whether the job passed. It now counts what
// the gate decides, and these are the two directions that separates.
it("counts what the gate decides, not how many steps spoke", () => {
  const findings = [
    { name: "quiet", error: null, issues: [] },
    { name: "noise only", error: null, issues: [CONSOLE_FORM] },
    { name: "one real issue among noise", error: null, issues: [CONSOLE_FORM, "a real defect"] },
    { name: "failed", error: "the page did not load", issues: [] },
  ];
  // Four steps spoke; two of them are the gate's business. A step with one real issue among
  // noise is blocking, which is the direction a summary that counted noise would hide.
  expect(summaryLine(findings)).toBe("4 steps, 2 blocking, 1 with known noise only.");
});

it("says nothing is blocking when every issue is on the list, and still says how many steps ran", () => {
  // The green run, which is the shape the old line got wrong: the total stays because it is the
  // one thing the old line did well, and the blocking count is stated rather than omitted.
  expect(summaryLine([{ error: null, issues: [CONSOLE_FORM] }, { error: null, issues: [] }])).toBe(
    "2 steps, 0 blocking, 1 with known noise only.",
  );
});

// The sentence and the exit code are two readers of one decision, and the cut that introduced
// the sentence gave each reader its own copy of the predicate. This case pins the relationship
// rather than either copy: the number printed is the length of the list the gate acts on.
it("prints the number the gate acts on", () => {
  const findings = [
    { name: "quiet", error: null, issues: [] },
    { name: "noise only", error: null, issues: [CONSOLE_FORM] },
    { name: "one real issue among noise", error: null, issues: [CONSOLE_FORM, "a real defect"] },
    { name: "failed", error: "the page did not load", issues: [] },
    { name: "noise and a failure", error: "boom", issues: [CONSOLE_FORM] },
  ];
  const printed = /^(\d+) steps, (\d+) blocking, (\d+) with known noise only\.$/.exec(summaryLine(findings));
  if (!printed) throw new Error(`the summary line did not parse: ${summaryLine(findings)}`);
  expect(Number(printed[1])).toBe(findings.length);
  expect(Number(printed[2])).toBe(findings.filter(isBlocking).length);
  // The direction a sentence that counted noise would get wrong: five steps spoke, three block,
  // and the noise-only step is counted in the third number rather than in the second.
  expect(Number(printed[2])).toBe(3);
  expect(Number(printed[3])).toBe(1);
});

// The gate itself is a script, not a module a spec can mount, so its half of the relationship is
// read from its source: it must apply the shared predicate, and it must not carry a second copy
// of the expression. Reverting it to `f.issues.length` was silent before this case existed -
// every other case still passed while the exit code counted noise and the sentence did not.
it("has one predicate, and the gate applies it", () => {
  const gate = fs.readFileSync(path.join(__dirname, "..", "..", "tests", "ui", "ui.mjs"), "utf8");
  expect(gate).toContain("findings.filter(isBlocking)");
  expect(gate).not.toContain("issues.some((i) => !isNoise(i))");
  expect(gate).toContain("isBlocking,");
});

it("masks nothing else about the log viewer", () => {
  // A different message from the same component is a different defect, and the
  // row's whole point is that one masked string hid another.
  expect(isNoise("console: [LogViewer] Invalid log format: SyntaxError")).toBe(false);
  expect(isNoise("console: [LogViewer] Failed to connect: boom")).toBe(false);
  expect(isNoise("console: [LogViewer] WebSocket closed: url=ws://x code=1006")).toBe(false);
});

const SOCKET = "[LogViewer] WebSocket error: url=ws://localhost:4000 readyState=3";

const REAL_OVERLAY =
  "Next error overlay open: \"Console Error[LogViewer] WebSocket error: url=ws://localhost:6008/ readyState=3src/app/dashboard/loggers/page.tsx (264:19) @ LogViewer.useEffect.connectWebSocketOpen in Editor 262 | // before close, so there is no close code yet; what is worth printing is 263 | // which socket to which address failed, and the close handler prints why.> 264 | console.error( | ^ 265 | `[LogViewer] WebSocket error: url=${socket.url} readyState=${socket.readyState}`, 266 | ); 267 | setIsConnected(false);Call Stack 4Show 3 ignore-listed frame(s)LogViewer.useEffect.connectWebSocketsrc/app/dashboard/loggers/page.tsx (264:19)\"";


it("masks the real overlay captured from CI run 48256773968 (row 1335)", () => {
  expect(REAL_OVERLAY.length).toBe(635);
  expect(isNoise(REAL_OVERLAY)).toBe(true);
});

it("masks the Console Error header, optionally preceded by the Next version, and only that header", () => {
  expect(isNoise(`Next error overlay open: "Console Error${SOCKET}"`)).toBe(true);
  expect(isNoise(`Next error overlay open: "Console Error ${SOCKET}"`)).toBe(true);
  expect(isNoise(`Next error overlay open: "Next.js 15.5.4 Console Error${SOCKET}"`)).toBe(true);
  expect(isNoise(`Next error overlay open: "Next.js 15.5.4 (stale) Console Error ${SOCKET}"`)).toBe(true);
  expect(isNoise(`Next error overlay open: "Console Error${SOCKET.replace("ws://", "wss://")}"`)).toBe(true);
});

it("does not mask the socket line under any other header, so a changed header turns the job red", () => {
  expect(isNoise(`Next error overlay open: "${SOCKET}"`)).toBe(false);
  expect(isNoise(`Next error overlay open: "Runtime Error${SOCKET}"`)).toBe(false);
  expect(isNoise(`Next error overlay open: "Unhandled Runtime Error ${SOCKET}"`)).toBe(false);
  expect(isNoise(`Next error overlay open: "Console Warning${SOCKET}"`)).toBe(false);
  expect(isNoise(`Next error overlay open: "Next.js 15.5.4 Something Else ${SOCKET}"`)).toBe(false);
  expect(isNoise(`Next error overlay open: "Console Error and more text ${SOCKET}"`)).toBe(false);
});

it("does not mask any other overlay, including other LogViewer ones", () => {
  // The overlay check is the only thing catching a real console error on any
  // page. If these go true, the UI job has stopped meaning anything.
  expect(
    isNoise('Next error overlay open: "Uncaught TypeError: cannot read properties of undefined"'),
  ).toBe(false);
  expect(isNoise('Next error overlay open: "[LogViewer] Invalid log format: SyntaxError"')).toBe(false);
  expect(isNoise('Next error overlay open: "[LogViewer] Failed to connect: boom"')).toBe(false);
  expect(isNoise('Next error overlay open: "[LogViewer] WebSocket closed: url=ws://x code=1006"')).toBe(false);
  // The socket line is not enough on its own: it has to be the overlay's message.
  expect(isNoise(`Next error overlay open: "Uncaught TypeError: boom ${SOCKET}"`)).toBe(false);
  expect(isNoise(`Next error overlay open: "Runtime Error: boom | ${SOCKET}"`)).toBe(false);
  expect(isNoise(`Something else: Next error overlay open: "${SOCKET}"`)).toBe(false);
  // The captured line with its message swapped for a real error is not excused, even
  // though everything after the message (the source frame naming the socket line) is
  // still the component's own text.
  expect(isNoise(REAL_OVERLAY.replace("[LogViewer] WebSocket error: url=ws://localhost:6008/ readyState=3", "TypeError: Cannot read properties of undefined"))).toBe(false);
  expect(isNoise(REAL_OVERLAY.replace("Console Error[LogViewer]", "Console Error[LogViewer] Failed to connect: boom [LogViewer]"))).toBe(false);
  // The unresolved form (what the source frame prints) is not the message the mask excuses.
  expect(isNoise('Next error overlay open: "Console Error[LogViewer] WebSocket error: url=${socket.url} readyState=${socket.readyState}"')).toBe(false);
  // And without a url and readyState it is not the socket line this row excuses.
  expect(isNoise('Next error overlay open: "[LogViewer] WebSocket error"')).toBe(false);
  expect(isNoise("page error: Uncaught TypeError: cannot read properties of undefined")).toBe(false);
  expect(isNoise('error banner on page: "something went wrong"')).toBe(false);
});

it("classifies against the prefix only, so a noise phrase further down does not excuse a real error", () => {
  const realError = `page error: Uncaught TypeError: boom | ${"x".repeat(400)} /wood-texture.jpg`;

  expect(NOISE_HAYSTACK).toBe(320);
  expect(isNoise(realError)).toBe(false);
});

it("still masks the known noise it was carrying before", () => {
  // The list moved file, not meaning: a spot check on both ends of it.
  expect(isNoise("console: Failed to load resource: the server responded with a status of 404")).toBe(
    true,
  );
  expect(isNoise("http 401 GET http://localhost:8080/api/logged-in-user")).toBe(true);
});
