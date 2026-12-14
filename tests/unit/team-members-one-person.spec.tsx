/**
 * @jest-environment jsdom
 */
// The team list carried four names over one photograph. Three of them were placeholders the owner
// had put there - nobody else has worked on this project - so the cards told a visitor that a team
// existed where there is one person, and the shared portrait is what gave it away. His answer was
// to remove them and to call the page what it now is: About the founder.
//
// So this keeps both halves of that decision: the data holds exactly one person, both surfaces say
// "About the founder" and neither says "our team", and no other name survives anywhere in the app.
// The last part is the one that matters over time - a seed, a fixture or a copied array that puts a
// name back has to red a case before it reaches a page.
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import React from "react";
import { render, screen } from "@testing-library/react";

import { teamMembers } from "../../apps/user-ui/src/shared/team-members";
import OurTeam from "../../apps/user-ui/src/app/(routes)/our-team/page";

const REPO = join(__dirname, "../..");
const USER_UI = join(REPO, "apps/user-ui/src");
const ABOUT = join(USER_UI, "app/(routes)/about-us/page.tsx");
// The scan walks every app and every package, not just the one these pages live in: a name
// reintroduced on the seller or admin surface is the same false claim on a different page, and a
// guard scoped to the app that happened to need it first protects nothing else.
const SCANNED = [join(REPO, "apps"), join(REPO, "packages")];
const SKIP = new Set(["node_modules", ".next", "dist", "build", "coverage"]);

/** Every .ts/.tsx file under a directory, so a new page cannot be missed by a fixed list. */
const sourceFiles = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx)$/.test(entry)) out.push(path);
  }
  return out;
};

it("holds one person, and it is him", () => {
  expect(teamMembers).toHaveLength(1);
  expect(teamMembers[0].name).toBe("Zeyad Mohamed");
  // His own photograph: the four cards used to share this one file, which is what made them read
  // as four people over one face.
  expect(teamMembers[0].photo).toBe("/assets/zeyad.jpg");
  // And a line about him rather than the sentence that was repeating on three cards.
  expect(teamMembers[0].role).not.toMatch(/^Front-end Developer$/i);
  expect(teamMembers[0].bio).not.toMatch(/^3\+ years of experience in Web Development\.?$/i);
});

it("prints one card, under a heading about one person", () => {
  const { container } = render(React.createElement(OurTeam));

  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("About the founder");
  const names = Array.from(container.querySelectorAll("h3")).map((node) =>
    String(node.textContent ?? "").trim(),
  );
  expect(names).toEqual(["Zeyad Mohamed"]);
  // One card, one photograph. Two images would mean a second card got in without a name.
  expect(container.querySelectorAll("img")).toHaveLength(1);
});

it("says About the founder on the about page too, and no team plural on either surface", () => {
  // A source assertion for the about page, which mounts a footer that reads categories: the claim
  // is about the words on the page, and both surfaces take their list from the one module above.
  const about = readFileSync(ABOUT, "utf8");
  expect(about).toContain("About the founder");
  expect(about).not.toMatch(/>\s*(<strong[^>]*>O<\/strong>)?ur Team\s*</);
  expect(about).not.toMatch(/people behind/i);
  // The founder page needs no source check: the case above renders it and reads its heading, which
  // is the stronger assertion - a comment there quotes the old wording on purpose, and a guard that
  // scans prose would red on the history rather than on the page.
});

it("names nobody else anywhere in the apps or the packages", () => {
  // This case used to be called "anywhere in the app" and walked apps/user-ui/src alone, which
  // said more than it measured: a name put back on the seller or admin surface stayed green. It
  // now walks every app and every package. This file is the one exception - its own array below
  // names the three, which is how it refuses them.
  const gone = ["Mostafa", "Sohila", "Mahmoud"];
  const self = __filename;
  const files = SCANNED.flatMap((dir) => sourceFiles(dir)).filter((file) => file !== self);
  // A walk that found nothing would pass every assertion after it.
  expect(files.length).toBeGreaterThan(100);
  const offenders: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const name of gone) {
      if (text.includes(name)) offenders.push(`${name} in ${file.slice(REPO.length + 1)}`);
    }
  }
  expect(offenders).toEqual([]);
});
