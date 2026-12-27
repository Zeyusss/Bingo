// The search toolbar, measured inside a phone viewport on the rendered page.
//
// Why this file exists: nothing rendered the search page or the header, so a toolbar wider than a
// 390px viewport was found by a buyer rather than by a test. Measured on the head before #1977:
// /search at 390 gave document.scrollWidth 537 with the Filters control at x431..537 - entirely
// outside the viewport - while /products, /offers, /todays-deals and /trending all measured 390
// with Filters at x18..115. A unit spec cannot hold this: jsdom lays nothing out, so the numbers
// above are a browser's.
//
// The invariant is the one a phone user feels, not a class name: the document does not scroll
// sideways, and every control in the toolbar sits inside the viewport's width. Both are read on
// every page that carries the toolbar, at 390 and at 1280, because a rule that holds at one width
// is not a rule - and the four pages that never broke are the control that says the measurement
// itself is sound.
//
// Both invariants are asserted on all five pages. The control is found by
// `data-testid="page-filters-button"`, which the shared FilterButton and the search page's own button
// both carry - not by its text, because the header funnel carries the same accessible name and
// satisfied the wait on a page with no toolbar.
//
// A page with no toolbar has three answers, not two. Where the page has results and no control, that
// is a finding: a toolbar that did not render leaves a page that scrolls nowhere, so the width
// assertion cannot see it. Where the page has no results, there is nothing to filter, so the absence
// is the page's empty state - recorded as "nothing to filter" in the JSON and printed, rather than
// passed silently or reported as a defect. A check that gives the same answer for "broken" and for
// "nothing to do" is a check people stop reading.
//
// Run by .github/workflows/ui-e2e.yml against the local stack, like ui.mjs and queue-widths.mjs.
import { createRequire } from "module";
import fs from "fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const { geoSummary, stubGeo } = require("./geo.js");

const USER_UI = process.env.USER_UI_URL || "http://localhost:3000";
const OUT = "tests/ui/out";
fs.mkdirSync(OUT, { recursive: true });

// The page that broke, then the four that did not: they share the toolbar and the header, so a
// failure on all five is a measurement or a build problem rather than a layout finding, and the
// script says which.
const PAGES = ["/search", "/products", "/offers", "/todays-deals", "/trending"];
const WIDTHS = [390, 1280];
const NARROW = 390;

const CONTROL = '[data-testid="page-filters-button"]';

const measure = async (page) => {
  // The toolbar's own control, by the name it was given for this. Waiting on the text "Filters"
  // instead is satisfied by the header funnel, which carries the same accessible name: the wait
  // passed on a page whose toolbar had not rendered, the page was measured with nothing in it, and a
  // vanished toolbar looked like a clean viewport.
  await page.waitForSelector(CONTROL, { timeout: 15000 }).catch(() => null);
  return page.evaluate((selector) => {
    const viewport = window.innerWidth;
    const doc = document.documentElement;
    const control = document.querySelector(selector);
    const box = control ? control.getBoundingClientRect() : null;
    // What the page has to filter. A listing with nothing in it legitimately draws no toolbar, and a
    // check that reports the same finding for "broken" and for "nothing to do" stops being read - the
    // empty state is its own answer, printed and recorded rather than passed silently.
    const results = document.querySelectorAll('a[href*="/product/"]').length;
    return {
      viewport,
      scrollWidth: doc.scrollWidth,
      results,
      state: box ? "measured" : results === 0 ? "nothing to filter" : "control missing",
      control: box
        ? {
            left: Math.round(box.left),
            right: Math.round(box.right),
            width: Math.round(box.width),
            inside: box.left >= 0 && box.right <= viewport + 0.5,
          }
        : null,
    };
  }, CONTROL);
};

const main = async () => {
  const browser = await chromium.launch();
  const findings = [];
  const report = [];
  try {
    for (const width of WIDTHS) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      await stubGeo(context);
      const page = await context.newPage();
      for (const path of PAGES) {
        await page.goto(USER_UI + path, { waitUntil: "domcontentloaded" });
        const measured = await measure(page);
        report.push({ width, path, ...measured });
        if (measured.scrollWidth > width + 0.5) {
          findings.push(`${path} at ${width}: document scrolls sideways (scrollWidth ${measured.scrollWidth})`);
        }
        if (!measured.control && measured.results > 0) {
          // A finding wherever the page has results to filter: a toolbar that vanished leaves a page
          // that scrolls nowhere, so the sideways-scroll assertion cannot catch it. Where there are no
          // results, the absence is the page's own empty state and the line below says so.
          findings.push(
            `${path} at ${width}: ${measured.results} result(s) and no toolbar control, so nothing was measured`,
          );
        } else if (measured.control && !measured.control.inside) {
          findings.push(
            `${path} at ${width}: Filters at x${measured.control.left}..${measured.control.right}, outside the ${width} viewport`,
          );
        }
        console.log(
          `${path} at ${width}: scrollWidth ${measured.scrollWidth}, ${measured.results} result(s), ${
            measured.control
              ? `control x${measured.control.left}..${measured.control.right}`
              : `no control - ${measured.state}`
          }`,
        );
      }
      await context.close();
    }

    fs.writeFileSync(`${OUT}/search-toolbar-fits.json`, JSON.stringify({ widths: WIDTHS, report, findings }, null, 2));

    // A finding on the four pages that never broke means the measurement is wrong, not the layout:
    // they are the control, and the message says so rather than sending someone to the wrong file.
    const onControlPages = findings.filter((line) => !line.startsWith("/search "));
    if (findings.length) {
      console.error(`search toolbar: ${findings.length} finding(s)`);
      for (const line of findings) console.error(`  ${line}`);
      if (onControlPages.length) {
        console.error(
          "  the four pages that measured 390 with the control inside it are also failing: suspect the measurement or the build before the layout",
        );
      }
      process.exitCode = 1;
    } else {
      console.log(`search toolbar: ${PAGES.length} pages x ${WIDTHS.length} widths, no findings`);
    }
  } finally {
    await browser.close().catch(() => {});
    // In the finally, so the number is printed on a run that threw as well as a clean one.
    console.log(geoSummary());
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
