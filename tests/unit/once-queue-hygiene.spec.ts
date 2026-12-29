// Row todo-01M9G4FNRHA61RC5Q82Q1XAFKB: `clearAllMocks` does not empty a `mockResolvedValueOnce` queue,
// so a queued answer survives into the next test - and a case can pass on the previous case's fixture.
//
// This file is the instrument's own coverage, in two halves. The first half is the measurement: what
// clearing and resetting actually do to a queue on this repo's jest, as cases rather than as a claim.
// The second half holds `scripts/check-once-queue-hygiene.js` to what it says it finds, with fixtures
// for each direction, so a scanner that stops seeing the hazard reds here rather than approving every
// file in the tree.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { scanFile, scan, report, RECORDED_HAZARDS, RECORDED_BEFORE_EACH } = require("../../scripts/check-once-queue-hygiene");

describe("what a jest reset does to a queued answer", () => {
  it("clearAllMocks leaves the queue, so the next call reads a value nobody queued for it", async () => {
    const read = jest.fn();
    read.mockResolvedValue("the default");
    read.mockResolvedValueOnce("queued for this case").mockResolvedValueOnce("queued and not used here");

    await expect(read()).resolves.toBe("queued for this case");

    // The hazard, in one line: the call log is gone and the queue is not.
    jest.clearAllMocks();
    await expect(read()).resolves.toBe("queued and not used here");

    // Consumed here on purpose. Leaving it would make this case the thing it is about - the next
    // case in this file would read a value this one queued.
    await expect(read()).resolves.toBe("the default");
  });

  it("resetAllMocks empties the queue and drops the implementation, which is why the row's second half is wrong", async () => {
    const read = jest.fn();
    read.mockResolvedValue("the default");
    read.mockResolvedValueOnce("queued for this case").mockResolvedValueOnce("never read");

    await expect(read()).resolves.toBe("queued for this case");

    jest.resetAllMocks();
    // No leftover answers, and no default either: the implementation went with the queue, so the
    // call answers undefined rather than a promise.
    expect(read()).toBeUndefined();
  });
});

describe("the scanner that finds the shape", () => {
  const fixture = (name: string, source: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "once-queue-"));
    const file = join(dir, name);
    writeFileSync(file, source);
    return file;
  };

  it("calls a file that clears without resetting a hazard", () => {
    const file = fixture(
      "hazard.spec.ts",
      [
        'const read = jest.fn();',
        'beforeEach(() => { jest.clearAllMocks(); read.mockResolvedValue("d"); });',
        'it("a", async () => { read.mockResolvedValueOnce("one"); await read(); });',
      ].join("\n"),
    );
    expect(scanFile(file)).toMatchObject({ queues: 1, clears: true, resets: false, hazard: true });
  });

  it("calls a file that resets between tests clean, and one that resets per mock clean too", () => {
    const byAll = fixture(
      "clean.spec.ts",
      ['const read = jest.fn();', 'beforeEach(() => { jest.resetAllMocks(); });', 'it("a", () => { read.mockResolvedValueOnce("one"); });'].join("\n"),
    );
    const perMock = fixture(
      "clean-per-mock.spec.ts",
      ['const read = jest.fn();', 'beforeEach(() => { read.mockReset(); });', 'it("a", () => { read.mockResolvedValueOnce("one"); });'].join("\n"),
    );
    expect(scanFile(byAll)).toMatchObject({ hazard: false, resets: true });
    expect(scanFile(perMock)).toMatchObject({ hazard: false, perMockReset: true });
  });

  it("does not count a queue named in a comment, which is the difference between reading and grepping", () => {
    const file = fixture(
      "comment.spec.ts",
      ['// read.mockResolvedValueOnce("one") used to be here', 'it("a", () => { expect(1).toBe(1); });'].join("\n"),
    );
    expect(scanFile(file)).toMatchObject({ queues: 0, hazard: false });
  });

  it("counts a queue that sits inside a beforeEach separately, because there the leftover always lands", () => {
    const file = fixture(
      "before.spec.ts",
      ['const read = jest.fn();', 'beforeEach(() => { read.mockResolvedValueOnce("one"); });', 'it("a", () => {});'].join("\n"),
    );
    expect(scanFile(file)).toMatchObject({ queuedInBeforeEach: 1, hazard: true });
  });

  it("fails on one more queue inside a beforeEach, and does not fail when the broad population grows", () => {
    // The gate is the sharp shape only. A file that queues inside a beforeEach leaks on the next test
    // every time, so one more of those is worth stopping; one more file that merely carries the broad
    // shape is not, because that is the ordinary thing to write here and a gate on it becomes a
    // register of exemptions.
    const base = scan();
    expect(report({ ...base, queuedInBeforeEach: base.recordedBeforeEach + 1 }, { strict: true })).toBe(1);
    expect(report({ ...base, hazards: [...base.hazards, ...base.hazards] }, { strict: true })).toBe(0);
  });

  it("fails when it reads no file at all, rather than printing zero and passing", () => {
    // A root that has moved reads nothing. The check must say so as a failure, because a green step over an
    // empty walk is a check that turned itself off and kept reporting.
    const empty = mkdtempSync(join(tmpdir(), "once-queue-empty-"));
    const blind = scan({ root: empty });
    expect(blind.files).toBe(0);
    expect(report(blind, { strict: false })).toBe(1);
  });

  it("reads the real tree and finds the population it recorded, and --strict passes on it", () => {
    const result = scan();
    // A count, not a list: the files carrying the shape today are real and none of them was rewritten
    // by the cut that added this check. A new one has to be read, and this number moving is how that
    // reading is asked for.
    expect(result.hazards).toHaveLength(RECORDED_HAZARDS);
    // The sharp shape, which is the only thing --strict gates.
    expect(result.queuedInBeforeEach).toBe(RECORDED_BEFORE_EACH);
    expect(result.withQueues).toBeGreaterThan(0);
    expect(report(result, { strict: true })).toBe(0);
  });
});
