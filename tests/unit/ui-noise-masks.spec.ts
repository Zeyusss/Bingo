// The browser check's noise list, held in front of a test (row 510).
//
// The list decides what the UI job may ignore. It stayed red for weeks because
// one refusal produces two strings - a console line and the Next development
// overlay that console error opens - and only the console one was masked, so the
// mask looked finished while the job kept failing. The list is now a module with
// no imports, and this spec is what a widened mask has to face.
//
// The overlay case is deliberately not here yet: the mask for it depends on where
// the message sits in a captured overlay string, and nobody has one. It comes
// back as a fixture from a real run, not as a guess about what the text looks
// like.
import { NOISE, NOISE_HAYSTACK, isNoise } from "../../tests/ui/noise";

const CONSOLE_FORM =
  "console: [LogViewer] WebSocket error: url=ws://localhost:4000 readyState=3";

it("masks the console form of the log-stream refusal", () => {
  expect(isNoise(CONSOLE_FORM)).toBe(true);
});

it("masks nothing else about the log viewer", () => {
  // A different message from the same component is a different defect, and the
  // row's whole point is that one masked string hid another.
  expect(isNoise("console: [LogViewer] Invalid log format: SyntaxError")).toBe(false);
  expect(isNoise("console: [LogViewer] Failed to connect: boom")).toBe(false);
  expect(isNoise("console: [LogViewer] WebSocket closed: url=ws://x code=1006")).toBe(false);
});

it("does not mask an overlay that has no mask of its own", () => {
  // The overlay check is the only thing catching a real console error on any
  // page. If this ever goes true, the UI job has stopped meaning anything.
  expect(
    isNoise(
      'Next error overlay open: "Uncaught TypeError: cannot read properties of undefined"',
    ),
  ).toBe(false);
  expect(
    isNoise('Next error overlay open: "[LogViewer] WebSocket error: url=ws://x"'),
  ).toBe(false);
  expect(isNoise("page error: Uncaught TypeError: cannot read properties of undefined")).toBe(
    false,
  );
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
