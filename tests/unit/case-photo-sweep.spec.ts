// The case-photo sweep answers two questions that look alike and are not: what has outlived
// its retention, and what nothing references at all. Both are pinned here, separately, plus
// the ordering between them - because a retention deletion that shows up as an orphan on the
// next pass would let a broken cut-off hide behind the collector.

const {
  planSweep,
  retentionCandidates,
  orphanCandidates,
  referencedPhotos,
  remainingPhotos,
  storedPhotos,
  ORPHAN_MIN_AGE_HOURS,
} = require("../../scripts/lib/case-photo-sweep");
const { CASE_PHOTO_FOLDER, CASE_PHOTO_RETENTION_DAYS } = require("../../packages/libs/imagekit/case-photos");

const NOW = new Date("2026-12-13T00:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 60 * 60 * 1000);
// A listing row as ImageKit returns it: the age of the object is what the grace period reads.
const listed = (fileId: string, path: string, createdAt = daysAgo(3)) => ({ fileId, filePath: path, createdAt });

const caseRow = (overrides = {}) => ({
  id: "case-1",
  status: "decided",
  decidedAt: daysAgo(10),
  photos: [{ fileId: "file-1", path: "/case_photos/one.webp" }],
  ...overrides,
});

describe("the sweep and the constants it enforces", () => {
  it("uses the folder and the retention the code declares", () => {
    // The script runs outside the TS build, so its two literals are a copy. A copy that
    // drifts is a sweep pointed at the wrong folder, or one holding a number nobody chose.
    expect(CASE_PHOTO_FOLDER).toBe("/case_photos");
    expect(CASE_PHOTO_RETENTION_DAYS).toBe(120);
  });
});

describe("retention: photos past the window on a settled case", () => {
  it("takes a photo from a case decided longer ago than the window", () => {
    const { photos, cutoff } = retentionCandidates([caseRow({ decidedAt: daysAgo(121) })], NOW, 120);
    expect(photos).toHaveLength(1);
    expect(photos[0]).toMatchObject({ caseId: "case-1", fileId: "file-1", path: "/case_photos/one.webp" });
    expect(cutoff.toISOString()).toBe(daysAgo(120).toISOString());
  });

  it("leaves a photo inside the window alone", () => {
    const { photos } = retentionCandidates([caseRow({ decidedAt: daysAgo(119) })], NOW, 120);
    expect(photos).toHaveLength(0);
  });

  it("leaves a case that is still running alone however old it is", () => {
    // The clock is the decision, not the opening: an open case can sit for months and its
    // photos are still the evidence somebody is about to read.
    const { photos } = retentionCandidates(
      [caseRow({ status: "awaiting_seller", decidedAt: null, photos: [{ fileId: "f", path: "/case_photos/a.webp" }] })],
      NOW,
      120,
    );
    expect(photos).toHaveLength(0);
  });

  it("counts a closed case by the decision it was closed after", () => {
    const { photos } = retentionCandidates([caseRow({ status: "closed", decidedAt: daysAgo(200) })], NOW, 120);
    expect(photos).toHaveLength(1);
  });

  it("refuses to date a settled case with no decidedAt, and says so rather than deleting it", () => {
    const { photos, undatedCases } = retentionCandidates([caseRow({ decidedAt: null })], NOW, 120);
    expect(photos).toHaveLength(0);
    expect(undatedCases).toEqual([{ caseId: "case-1", photos: 1 }]);
  });

  it("reads a row with no photos, or a photos value that is not a list, as nothing to delete", () => {
    expect(storedPhotos({ photos: null })).toEqual([]);
    expect(storedPhotos({ photos: { fileId: "x" } })).toEqual([]);
    expect(storedPhotos({ photos: [{ path: "/case_photos/a.webp" }] })).toEqual([
      { fileId: null, path: "/case_photos/a.webp" },
    ]);
  });
});

describe("orphans: objects no case row references", () => {
  it("takes a listed file that no row points at, once it is past the grace period", () => {
    const referenced = referencedPhotos([caseRow()]);
    const { orphans } = orphanCandidates(
      [listed("file-1", "/case_photos/one.webp"), listed("file-2", "/case_photos/two.webp")],
      referenced,
      NOW,
    );
    expect(orphans.map((file: any) => file.fileId)).toEqual(["file-2"]);
  });

  it("leaves a file younger than the grace period alone, because its case may still be being written", () => {
    // The upload route puts the photo up before the case exists. In that window the file is
    // in the folder with no row pointing at it - which is this rule exactly - and deleting it
    // would take the evidence out from under a case that is still being filled in.
    const { orphans, tooNew } = orphanCandidates([listed("file-new", "/case_photos/new.webp", hoursAgo(1))], referencedPhotos([]), NOW);
    expect(orphans).toHaveLength(0);
    expect(tooNew.map((file: any) => file.fileId)).toEqual(["file-new"]);
    expect(ORPHAN_MIN_AGE_HOURS).toBe(24);
  });

  it("leaves an object whose age the listing does not carry", () => {
    const { orphans, tooNew } = orphanCandidates([{ fileId: "file-x", filePath: "/case_photos/x.webp" }], referencedPhotos([]), NOW);
    expect(orphans).toHaveLength(0);
    expect(tooNew).toHaveLength(1);
  });

  it("leaves a file a running case still references", () => {
    // An open case's photo is evidence a person is about to open. The collector must not be
    // able to take it just because the case is not decided yet.
    const referenced = referencedPhotos([
      caseRow({ id: "case-2", status: "open", decidedAt: null, photos: [{ fileId: "file-9", path: "/case_photos/nine.webp" }] }),
    ]);
    const { orphans } = orphanCandidates([listed("file-9", "/case_photos/nine.webp")], referenced, NOW);
    expect(orphans).toHaveLength(0);
  });

  it("matches on the path as well as the id, so a renamed file a row still names is kept", () => {
    const referenced = referencedPhotos([caseRow({ photos: [{ fileId: "file-1", path: "/case_photos/old-name.webp" }] })]);
    const { orphans } = orphanCandidates([listed("file-new", "/case_photos/old-name.webp")], referenced, NOW);
    expect(orphans).toHaveLength(0);
  });
});

describe("clearing the row, so the sweep converges", () => {
  it("drops the deleted photos and keeps the ones still there", () => {
    // Without this the next run plans the same photo, the object is gone, deleteFile throws,
    // and the row still names a file that no longer exists - a broken photo on the case page,
    // from the sweep meant to tidy up.
    const remaining = remainingPhotos(
      [{ fileId: "file-old", path: "/case_photos/old.webp" }, { fileId: "file-keep", path: "/case_photos/keep.webp" }],
      ["file-old", "/case_photos/old.webp"],
    );
    expect(remaining).toEqual([{ fileId: "file-keep", path: "/case_photos/keep.webp" }]);
  });

  it("leaves the row empty rather than null when every photo went", () => {
    expect(remainingPhotos([{ fileId: "file-1", path: "/case_photos/one.webp" }], ["file-1"])).toEqual([]);
  });
});

describe("one run, retention first", () => {
  const files = [
    listed("file-old", "/case_photos/old.webp"),
    listed("file-live", "/case_photos/live.webp"),
    listed("file-lost", "/case_photos/lost.webp"),
  ];

  const plan = planSweep({
    cases: [
      caseRow({ id: "case-old", status: "closed", decidedAt: daysAgo(365), photos: [{ fileId: "file-old", path: "/case_photos/old.webp" }] }),
      caseRow({ id: "case-live", status: "open", decidedAt: null, photos: [{ fileId: "file-live", path: "/case_photos/live.webp" }] }),
    ],
    files,
    now: NOW,
    retentionDays: 120,
  });

  it("reports the expired photo under retention", () => {
    expect(plan.retention.map((photo: any) => photo.fileId)).toEqual(["file-old"]);
  });

  it("does not report that same file again as an orphan", () => {
    // The ordering, made visible: without it the file is on both lists, and a retention bug
    // looks like the collector doing its job.
    expect(plan.orphans.map((file: any) => file.fileId)).toEqual(["file-lost"]);
  });

  it("keeps the running case's photo off both lists", () => {
    const all = [...plan.retention.map((photo: any) => photo.fileId), ...plan.orphans.map((file: any) => file.fileId)];
    expect(all).not.toContain("file-live");
  });
});

describe("a chargeback the retention window does not account for", () => {
  // The window is the provider's dispute window measured from `decidedAt`, but a chargeback is
  // opened against the order's payment and can arrive after it. These four cases are the whole
  // proof of that rule: no row in the data has ever met it, and /case_photos holds nothing.

  it("holds a settled case's photos while a chargeback on its order is open", () => {
    const row = caseRow({ orderId: "order-1", decidedAt: daysAgo(200) });
    const plan = planSweep({ cases: [row], files: [], now: NOW, retentionDays: 120, heldOrderIds: new Set(["order-1"]) });

    expect(plan.retention).toEqual([]);
    expect(plan.heldCases).toHaveLength(1);
    expect(plan.heldCases[0]).toMatchObject({ caseId: "case-1", orderId: "order-1", photos: 1 });
    // The reason names the order, so a person reading the run knows which dispute to close.
    expect(plan.heldCases[0].reason).toContain("order-1");
  });

  it("deletes the same case once no dispute on its order is open", () => {
    // The other direction, on the same row: an answer (won, lost, closed_other) is not a hold,
    // because the caller passes only the orders whose dispute is still `open`.
    const row = caseRow({ orderId: "order-1", decidedAt: daysAgo(200) });
    const plan = planSweep({ cases: [row], files: [], now: NOW, retentionDays: 120, heldOrderIds: new Set() });

    expect(plan.heldCases).toEqual([]);
    expect(plan.retention.map((photo: { fileId: string }) => photo.fileId)).toEqual(["file-1"]);
  });

  it("holds by the case's own order, not by any order with a dispute", () => {
    // A set that holds some other order must not keep this case's photos: a hold that matched
    // anything would stop the sweep on the whole collection the first time any dispute opened.
    const row = caseRow({ orderId: "order-1", decidedAt: daysAgo(200) });
    const plan = planSweep({ cases: [row], files: [], now: NOW, retentionDays: 120, heldOrderIds: new Set(["order-2"]) });

    expect(plan.heldCases).toEqual([]);
    expect(plan.retention).toHaveLength(1);
  });

  it("never reports a held photo as an orphan, however unreferenced the folder looks", () => {
    // The hold keeps the row, and the row keeps the reference - but the ordering has to hold
    // even if the reference read changes: a held file must not be swept by the collector.
    const row = caseRow({ orderId: "order-1", decidedAt: daysAgo(200) });
    const files = [listed("file-1", "/case_photos/one.webp")];
    const plan = planSweep({ cases: [row], files, now: NOW, retentionDays: 120, heldOrderIds: new Set(["order-1"]) });

    expect(plan.heldCases).toHaveLength(1);
    expect(plan.retention).toEqual([]);
    expect(plan.orphans).toEqual([]);
  });
});

describe("the hold selects what is not an answer, and the run says how much it held", () => {
  // The script itself is not imported by any case - it opens a Prisma client and an ImageKit
  // client at module scope - so these two read its source. That is the whole of what pins the
  // CLI's application of the rule: the cases above prove `planSweep`, not the run.
  const fs = require("node:fs");
  const path = require("node:path");
  const script = fs.readFileSync(path.join(__dirname, "../../scripts/purge-case-photos.mjs"), "utf8");
  // Read rather than imported: that module constructs a PrismaClient at module scope, so importing
  // it here would need a DATABASE_URL to open a connection this case never uses.
  const sweepSource = fs.readFileSync(
    path.join(__dirname, "../../apps/order-service/src/utils/chargeback-writes-sweep.ts"),
    "utf8",
  );
  const declaredIn = (text: string) => {
    const match = text.match(/DISPUTE_DECIDED_STATES = \[([^\]]*)\]/);
    expect(match).not.toBeNull();
    return (match as RegExpMatchArray)[1].split(",").map((part: string) => part.trim().replace(/^"|"$/g, "")).filter(Boolean);
  };

  it("holds on a state that is not one of the three answers, rather than on `open`", () => {
    // `state: "open"` would treat any state this tree does not write - a backfill, a hand fix, a
    // future arm - as decided, and delete the photos of a dispute that may still be live. The
    // direction has to be the other one: only an answer releases the hold.
    expect(script).toContain("state: { notIn: DISPUTE_DECIDED_STATES }");
    // The query form, not the phrase: the comment above the query names `state: "open"` to explain
    // why it is not that.
    expect(script).not.toContain('where: { state: "open" }');
  });

  it("keeps its copy of the decided states equal to the one the sweep selects on", () => {
    // Two literals, one meaning: the script runs outside the TS build, so the copy is a copy, and
    // a state added to one and not the other is a hold that stops holding for that state.
    expect(declaredIn(sweepSource)).toEqual(["won", "lost", "closed_other"]);
    expect(declaredIn(script)).toEqual(declaredIn(sweepSource));
  });

  it("prints the held count in the totals line, not only in its own section", () => {
    // A run that holds forty cases and deletes two must not read as a two-file run at the top.
    const totals = script.split("\n").find((line: string) => line.includes("Deleted ${deleted} of ${total}"));
    expect(totals).toBeDefined();
    expect(script).toMatch(/Deleted \$\{deleted\} of \$\{total\}[\s\S]{0,400}Held by an open chargeback: \$\{held\}/);
  });
});
