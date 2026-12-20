// The case-photo sweep answers two questions that look alike and are not: what has outlived
// its retention, and what nothing references at all. Both are pinned here, separately, plus
// the ordering between them - because a retention deletion that shows up as an orphan on the
// next pass would let a broken cut-off hide behind the collector.

const {
  disputeClock,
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

// The dispute arm (row: case-photo retention). The retention number is 120 days because that is the
// provider's dispute window, and until this arm existed nothing read a dispute at all: the cutoff ran
// from `decidedAt` while the provider's window runs from the payment, so a case decided early in an
// order's life reached decidedAt + 120d while a chargeback on that payment could still open. No case
// row in production carries photos and the folder has never held an object, so the defect is
// unexercised rather than absent - the state is constructed here because there is no instance of it
// to find.
describe("retention: the dispute clock", () => {
  const disputed = (overrides = {}) => ({
    ...caseRow({ decidedAt: daysAgo(200) }),
    disputes: [{ state: "open", openedAt: daysAgo(30) }],
    ...overrides,
  });

  it("holds the photos of a settled case whose dispute is still open", () => {
    const plan = retentionCandidates([disputed()], NOW, 120);

    expect(plan.photos).toHaveLength(0);
    expect(plan.heldCases).toEqual([
      expect.objectContaining({ caseId: "case-1", states: ["open"] }),
    ]);
  });

  it("measures the window from the dispute's decision, not the case's", () => {
    // Decided 200 days ago, dispute decided 10 days ago: inside the window the number was chosen
    // for, because that window starts when the bank ruled.
    const recentlyResolved = disputed({ disputes: [{ state: "lost", decidedAt: daysAgo(10) }] });
    expect(retentionCandidates([recentlyResolved], NOW, 120).photos).toHaveLength(0);

    // Both clocks past the window: the photo goes, and the reason names the dispute.
    const longResolved = disputed({ disputes: [{ state: "won", decidedAt: daysAgo(150) }] });
    const plan = retentionCandidates([longResolved], NOW, 120);
    expect(plan.photos).toHaveLength(1);
    expect(plan.photos[0].reason).toContain("dispute decided");
  });

  it("keeps the case's own clock when it was decided after its dispute closed", () => {
    // The evidence is no more live than the case is: a dispute closed 300 days ago and a case
    // decided 200 days ago is measured from the decision.
    const row = disputed({
      decidedAt: daysAgo(200),
      disputes: [{ state: "closed_other", decidedAt: daysAgo(300) }],
    });
    const plan = retentionCandidates([row], NOW, 120);
    expect(plan.photos).toHaveLength(1);
    expect(plan.photos[0].reason).toContain("decided ");
  });

  it("counts a settled case with no date and no dispute as undated, as before", () => {
    const row = caseRow({ decidedAt: null, disputes: [] });
    const plan = retentionCandidates([row], NOW, 120);
    expect(plan.photos).toHaveLength(0);
    expect(plan.undatedCases).toEqual([{ caseId: "case-1", photos: 1 }]);
  });
});
