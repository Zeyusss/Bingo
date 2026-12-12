// The reconciliation queue's two-column card, measured at the widths the band covers.
//
// Why this file exists: the card's second track was `auto` and took the shop cell's
// max-content, so an 81-character shop name took 554px of a 632px card at a 1024 viewport
// and left 30 for a column that needs 120. The track is bounded now, but a unit spec can
// only pin the mechanism - jsdom measures nothing - and the mechanism can stay while the
// outcome breaks: change the card's padding, add a sibling column, and the card clips again
// with every class assertion still passing. This measures the rendered page instead.
//
// The invariant, per cell of every seeded row: its content does not exceed its box
// (scrollWidth <= clientWidth), and no two cells' boxes overlap. Both are read at each
// width for three shop-name lengths, one row per length, because a bound that holds for a
// 60-character name is not a bound.
//
// Run by .github/workflows/ui-e2e.yml against the local stack, like ui.mjs.
import { createRequire } from "module";
import fs from "fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const { PrismaClient } = require("@prisma/client");
const bcrypt = require("bcryptjs");

const GATEWAY = "http://localhost:8080";
const ADMIN_UI = "http://localhost:3002";
const OUT = "tests/ui/out";
fs.mkdirSync(OUT, { recursive: true });

const prisma = new PrismaClient();
const { assertTestDatabase } = require("../support/test-database.js");
// This script seeds and removes rows on the stack it points at, so the name has to say
// it is a test database before the first write.
assertTestDatabase(process.env.DATABASE_URL, "tests/ui/queue-widths.mjs");
const run = Date.now().toString(36);
const PASSWORD = "Passw0rdTest1";
let phoneSeq = 0;
// users.phone and sellers.phone_number are unique with no default, so a constant would
// collide with the previous run's row (and with itself across the three sellers).
const freshPhone = () => String(2010000000000 + (Date.now() % 10000000) * 10 + phoneSeq++);
let ipCounter = 700;
const freshIp = () => `10.32.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`;

// One list, and the same one the unit spec names. The media-query boundary is measured on
// both sides - 1439 is the last width the card is drawn at, 1440 the first the table is - and
// below it, 1024, 960 and 920 are inside the band, 900 the last width the two-column card
// holds, 899 the first of the one-column stack, and 632 the narrowest screen the queue is
// used on.
// A longer list bought nothing: 990 against 1024 and 910 against 920 measured the same
// layout, and every extra width is another read of a route that allows twenty a minute.
const WIDTHS = [1440, 1439, 1024, 960, 920, 900, 899, 632];
const NAME_LENGTHS = [60, 81, 200];
// Each name is one unbroken run - the shape a breakpoint cannot survive and a bounded track
// has to wrap - and each is its own character, so a row on the page can be told from the
// other two and from whatever else the queue is carrying.
const NAMES = { 60: "S".repeat(60), 81: "B".repeat(81), 200: "Q".repeat(200) };
// The queue reads oldest stamp first, so the seeded rows sort to the top of page 1 and the
// page a browser shows is the one these rows are on. A fresh stamp would sort them behind
// every other row a stack already carries, and the check would then measure somebody
// else's rows - or none.
const SEEDED_STAMP = new Date("2000-01-01T00:00:00Z");

async function loginViaApi(ctx, path, email) {
  const res = await fetch(`${GATEWAY}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": freshIp() },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`login ${path} answered ${res.status}: ${(await res.text()).slice(0, 150)}`);
  const lines = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const cookies = lines
    .map((line) => {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      return { name: pair.slice(0, at).trim(), value: pair.slice(at + 1).trim(), domain: "localhost", path: "/" };
    })
    .filter((cookie) => cookie.name && cookie.value);
  if (!cookies.length) throw new Error(`login ${path} set no cookies`);
  await ctx.addCookies(cookies);
}

const seeded = { users: [], sellers: [], shops: [], orders: [] };

async function seed() {
  const adminEmail = `queue-widths-${run}@bingo.test`;
  const admin = await prisma.users.create({
    data: { name: "Queue Widths Admin", email: adminEmail, phone: freshPhone(), password: await bcrypt.hash(PASSWORD, 10), role: "admin" },
  });
  seeded.users.push(admin.id);
  // An order needs a buyer for its relation to point at. It does not sign in: the card draws
  // its name beside the shop's.
  const buyer = await prisma.users.create({
    data: { name: "Nadia Buyer", email: `queue-widths-buyer-${run}@bingo.test`, phone: freshPhone(), password: await bcrypt.hash(PASSWORD, 10), role: "user" },
  });
  seeded.users.push(buyer.id);
  for (const length of NAME_LENGTHS) {
    // One seller per shop: shops.sellerId is unique, so a shared seller would fail on the
    // second shop.
    const seller = await prisma.sellers.create({
      data: {
        name: `Queue Widths Seller ${length}`,
        email: `queue-widths-seller-${length}-${run}@bingo.test`,
        phone_number: freshPhone(),
        country: "EG",
        password: await bcrypt.hash(PASSWORD, 10),
        isVerified: true,
        verificationStatus: "Approved",
      },
    });
    seeded.sellers.push(seller.id);
    const shop = await prisma.shops.create({
      data: { name: NAMES[length], slug: `qw-${run}-${length}`, address: "1 Test St", category: [], socialLinks: [], sellerId: seller.id },
    });
    seeded.shops.push(shop.id);
    const order = await prisma.orders.create({
      data: {
        status: "Paid",
        shopId: shop.id,
        userId: buyer.id,
        total: 487,
        paymentMethod: "Credit Card",
        // The queue's own stamp, by kind: the page matches the kind or the sentence, and the
        // kind is the one a dispute writes, so this needs no copy of the sentence.
        needsReconciliationAt: SEEDED_STAMP,
        reconciliationKind: "dispute",
        reconciliationReason: "The bank decided the dispute for the cardholder after review.",
        isDeleted: false,
        createdAt: new Date(),
      },
    });
    seeded.orders.push(order.id);
  }
  return adminEmail;
}

/**
 * Take every row this run wrote back out.
 *
 * The queue is ordered oldest-stamp-first with a 20-row page, so leftovers from a previous
 * run pile up in front of the next one: by the seventh run the 200-character row - the case
 * the bound exists for - would sit on page 2, never measured, and the check would stay green
 * on other runs' rows.
 */
async function cleanup() {
  if (seeded.orders.length) await prisma.orders.deleteMany({ where: { id: { in: seeded.orders } } });
  if (seeded.shops.length) await prisma.shops.deleteMany({ where: { id: { in: seeded.shops } } });
  if (seeded.sellers.length) await prisma.sellers.deleteMany({ where: { id: { in: seeded.sellers } } });
  if (seeded.users.length) await prisma.users.deleteMany({ where: { id: { in: seeded.users } } });
}

/** Every cell of every row, with the numbers the invariant is read from. */
const measure = () =>
  Array.from(document.querySelectorAll("tbody tr")).map((tr) => {
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    };
    return {
      card: box(tr),
      cells: Array.from(tr.querySelectorAll("td")).map((td) => ({
        ...box(td),
        scrollWidth: td.scrollWidth,
        clientWidth: td.clientWidth,
        // Whole text: the seeded rows are recognised by their full name, and a truncated
        // prefix cannot tell one run of characters from another.
        text: (td.innerText || "").replace(/\s+/g, " "),
        label: (td.innerText || "").replace(/\s+/g, " ").slice(0, 40),
      })),
    };
  });

const overlaps = (a, b) =>
  Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 1 &&
  Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 1;

/**
 * Wait for the three seeded rows, and fail on the wait's own terms when they do not come.
 *
 * This used to swallow the timeout and let a row count report "drew 0 rows", which reads as
 * a layout regression when it is a slow stack, a login that did not land, or a queue that
 * paginated the seeds away. Each of those is a different thing to go and look at, so the
 * failure says which one this was.
 */
async function waitForSeededRows(page, width, throttled) {
  const names = NAME_LENGTHS.map((length) => NAMES[length]);
  const deadline = Date.now() + 45000;
  // Polled rather than waitForFunction so the limiter is checked while waiting, not after the
  // loop has given up: a 429 that arrives here used to surface as a layout failure, because the
  // collector was only read once every width had run. A harness that cannot tell a refused read
  // from a slow one is the defect this queue's own page is being fixed for.
  for (;;) {
    if (throttled.length) {
      throw new Error(
        `at ${width}px the queue answered 429 (${throttled[0]}). That is the admin queue's read limiter - 20 reads a minute per admin account - not a layout finding, and nothing was measured at this width.`,
      );
    }
    // The whole row text, unsliced, because the match below is against a name 200 characters
    // long and a sliced copy could never contain one. The slice is built for the message,
    // after the decision: a truncation that exists for a message must never feed the test that
    // decides whether the step passed.
    const drawn = await page
      .evaluate(() => Array.from(document.querySelectorAll("tbody tr")).map((tr) => tr.innerText || ""))
      .catch(() => []);
    if (names.every((name) => drawn.some((text) => text.includes(name)))) return;
    if (Date.now() > deadline) {
      const seen = drawn.length
        ? drawn.map((text) => `"${text.replace(/\s+/g, " ").slice(0, 90)}"`).join(" / ")
        : "no rows at all";
      throw new Error(
        `at ${width}px the queue never drew the seeded rows after 45s. What it drew instead: ${seen}. That is the page's own state, not a measurement - a row reading "Reading the queue..." is a read still in flight, a row carrying a sentence is a refused read, and no rows at all is neither. The seeded rows carry the oldest stamp, so they sort to the top of page 1.`,
      );
    }
    await new Promise((done) => setTimeout(done, 500));
  }
}

async function main() {
  let browser = null;
  try {
    const adminEmail = await seed();
    browser = await chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
    await loginViaApi(ctx, "/api/login-admin", adminEmail);
    const page = await ctx.newPage();

    // A 429 from the queue's own read limiter (20 reads a minute per admin account, and this
    // run makes one read per width) is not a layout finding, so it is caught here and said
    // in its own words rather than surfacing as "the rows never drew".
    const throttled = [];
    const reads = [];
    page.on("response", (response) => {
      if (!response.url().includes("admin-reconciliation-queue")) return;
      reads.push(response.status());
      if (response.status() === 429) throttled.push(response.url());
    });

    const failures = [];
    const report = [];
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(`${ADMIN_UI}/dashboard/reconciliation`, { waitUntil: "domcontentloaded", timeout: 60000 });
      await waitForSeededRows(page, width, throttled);
      // A webfont that settles after the measure moves a boundary by a pixel, which reads as
      // a layout regression that is not there. Fonts, then two frames, then measure.
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

      const rows = await page.evaluate(measure);
      await page.screenshot({ path: `${OUT}/queue-${width}.png`, fullPage: true }).catch(() => {});

      // Only the seeded rows are measured, found by name: the page may carry other stamped
      // orders, and a finding against a row this check did not seed is not this check's to
      // report.
      for (const length of NAME_LENGTHS) {
        const name = NAMES[length];
        const row = rows.find((candidate) => candidate.cells.some((cell) => cell.text.includes(name)));
        const label = `at ${width}px, the ${length}-character shop`;
        if (!row) {
          failures.push(`${label}: the row is not on the page, so this width measured nothing for it`);
          continue;
        }
        for (const [cellIndex, cell] of row.cells.entries()) {
          if (cell.scrollWidth > cell.clientWidth + 1) {
            failures.push(
              `${label}, cell ${cellIndex + 1} "${cell.label}": content is ${cell.scrollWidth}px inside a ${cell.clientWidth}px box`,
            );
          }
        }
        for (let a = 0; a < row.cells.length; a++) {
          for (let b = a + 1; b < row.cells.length; b++) {
            if (overlaps(row.cells[a], row.cells[b])) {
              failures.push(
                `${label}: cells ${a + 1} "${row.cells[a].label}" and ${b + 1} "${row.cells[b].label}" overlap`,
              );
            }
          }
        }
      }
      report.push({ width, rows: rows.length, cells: rows.reduce((n, r) => n + r.cells.length, 0) });
      console.log(`measured ${width}px: ${rows.length} row(s) drawn, ${report.at(-1).cells} cell(s)`);
    }

    fs.writeFileSync(
      `${OUT}/queue-widths.json`,
      JSON.stringify({ seeded, widths: WIDTHS, report, failures, throttled }, null, 2),
    );
    // Printed, not assumed: the ceiling is 20 reads a minute per admin account and this job is
    // the only thing that spends it here, so the number below is the headroom the next run has.
    const refused = reads.filter((status) => status === 429).length;
    console.log(
      `queue reads this run: ${reads.length} (${refused} refused, ceiling 20 a minute per admin account) for ${WIDTHS.length} widths`,
    );
    console.log(`queue widths: ${WIDTHS.length} widths x ${NAME_LENGTHS.length} name lengths, ${failures.length} finding(s)`);
    for (const failure of failures) console.error(`  ${failure}`);
    // Kept as a last resort, and in practice unreachable for the width that was refused: the
    // wait throws the same thing from inside itself, where it can also say which width it was.
    // A refused read that somehow lands after the last wait still fails here rather than
    // passing, which is the property that matters.
    if (throttled.length) {
      throw new Error(
        `the queue answered 429 ${throttled.length} time(s) (${throttled[0]}). That is the admin queue's read limiter - 20 reads a minute per admin account - not a layout finding.`,
      );
    }
    if (failures.length) process.exitCode = 1;
  } finally {
    // The browser closes here so a throw does not leave chromium running to the step timeout,
    // and the rows go back out for the reason cleanup() gives.
    if (browser) await browser.close().catch(() => {});
    await cleanup().catch((error) => console.error(`cleanup: ${error.message}`));
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
  });
