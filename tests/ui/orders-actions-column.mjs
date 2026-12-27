// The admin orders table at a 1280 window: the region scrolls and reads as static.
//
// Why this file exists (row 3829): at a 1280 window the table is wider than its card, so the Actions
// column is cut and its labels break mid-word. The column is reachable - scrolled to the end, the
// button sits inside the card and a click at its centre lands on the button - but nothing on the
// screen says there is more table past the card's edge. The defect is the missing signal, not an
// unreachable control.
//
// A unit spec cannot hold this: jsdom lays nothing out, so the numbers here are a browser's. What a
// unit case could pin is a class name, and the class name can stay while the outcome breaks - change
// the padding, add a column, or let the platform's overlay scrollbars come back, and the table clips
// again with every class assertion still passing. So the case is this measurement.
//
// Two fixtures, because the table's width is driven by its widest row and one fixture cannot answer
// both questions. A run of the previous version of this file proved it the hard way: it pinned the
// page to its own single row and the table then measured 886 in 886 at 1280 - it fitted, because the
// overflow it had been reporting came from other rows the page happened to be carrying. So:
//
//   - a NARROW shop row, which must FIT at 1440 and 1280. That is a real assertion: it catches a
//     change that makes the table overflow where it should not.
//   - a WIDE shop row, whose own 170-character name drives the overflow, which must OVERFLOW at 1280
//     and 1024, carry the edge shadow at 1280, and stay reachable and pressable after a scroll.
//
// The two searches are disjoint strings, so each measurement sees only its own row and the width it
// reports belongs to this script. The overflow is asserted relative to the container
// (`scrollWidth > clientWidth`) rather than against an absolute number: an absolute width would be a
// measurement of the font as much as of the layout, and would red on a machine with a different
// fallback font for no reason anyone could trace.
//
// The fix this file guards: the shared table's edge shadow, made strong enough to read. The shadow
// was already drawn whenever the table overflowed, at a ten-percent wash over white that faded over
// 40px - present, and too faint to be an affordance. A scrollbar cannot carry the signal instead:
// headless Chromium draws overlay scrollbars that take no space and appear only while scrolling,
// which is the platform behaviour that produced the row.
//
// 0.3 is a floor, not the claim. It is there so a gradient that is present and faint reds; whether a
// person reads the edge as a shadow is a picture, and the frame this file writes at each case is
// where that is judged. A one-pixel band at 0.32 would pass the number and fail the eye, and the
// number is not pretending otherwise.
//
// Every frame is written twice: one at rest, one after the scroll. A single post-scroll frame reads
// as the opposite of the defect, because after a scroll to the end the LEFT is clipped and the
// Actions column is fully visible - normal for a scrolled table, and not what an admin arrives at.
import { createRequire } from "module";
import fs from "fs";
import { adminSignIn } from "../e2e/admin-factor.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const { geoSummary, stubGeo } = require("./geo.js");
const { PrismaClient } = require("@prisma/client");
const bcrypt = require("bcryptjs");

const GATEWAY = "http://localhost:8080";
const ADMIN_UI = "http://localhost:3002";
const OUT = "tests/ui/out";
fs.mkdirSync(OUT, { recursive: true });

const prisma = new PrismaClient();
const { assertTestDatabase } = require("../support/test-database.js");
// This script seeds and removes rows on the stack it points at, so the name has to say it is a test
// database before the first write.
assertTestDatabase(process.env.DATABASE_URL, "tests/ui/orders-actions-column.mjs");

const run = Date.now().toString(36);
const PASSWORD = "Passw0rdTest1";
let phoneSeq = 0;
const freshPhone = () => String(2010000000000 + (Date.now() % 10000000) * 10 + phoneSeq++);
let ipCounter = 700;
const freshIp = () => `10.35.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`;

// The fixture's display strings are fixed, not run-suffixed: the table's width is driven by the
// longest cell, so a name that changed every run would make the measured overflow depend on which
// run seeded it. Only the columns that must be unique per run (email, phone, slug) carry the run id.
const BUYER_NAME = "Sami Buyer";
const NARROW_SHOP = "Narrow Actions Shop";
// One unbroken run, the shape a cell cannot wrap and a layout has to clip: this is the row whose own
// width drives the overflow, so the number belongs to this script and to nothing else on the page.
const WIDE_SHOP = `Wide Actions Shop ${"Q".repeat(170)}`;

// Each case is one page state: which row the list is narrowed to, and what that state must show.
const CASES = [
  { width: 1440, shop: NARROW_SHOP, label: "narrow", expect: "fits" },
  { width: 1280, shop: NARROW_SHOP, label: "narrow", expect: "fits" },
  { width: 1280, shop: WIDE_SHOP, label: "wide", expect: "overflows", shadow: true },
  { width: 1024, shop: WIDE_SHOP, label: "wide", expect: "overflows" },
];

const seeded = { users: [], sellers: [], shops: [], orders: [] };

async function seedShop(name, slug, buyerId) {
  const seller = await prisma.sellers.create({
    data: {
      name: `Orders Actions Seller ${slug}`,
      email: `orders-actions-seller-${slug}-${run}@bingo.test`,
      phone_number: freshPhone(),
      country: "EG",
      password: await bcrypt.hash(PASSWORD, 10),
      isVerified: true,
      verificationStatus: "Approved",
    },
  });
  seeded.sellers.push(seller.id);
  const shop = await prisma.shops.create({
    data: { name, slug: `${slug}-${run}`, address: "1 Test St", category: [], socialLinks: [], sellerId: seller.id },
  });
  seeded.shops.push(shop.id);
  // The list reads createdAt desc with a 20-row page, so a stamp in the future puts these rows first.
  // `notifiedAt` empty with a paid status is the shape that draws both buttons in the Actions cell -
  // the widest that column gets, and therefore the shape the row was measured on.
  const order = await prisma.orders.create({
    data: {
      status: "Paid",
      shopId: shop.id,
      userId: buyerId,
      total: 487,
      paymentMethod: "Credit Card",
      notifiedAt: null,
      isDeleted: false,
      createdAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
  });
  seeded.orders.push(order.id);
}

async function seed() {
  // The display names are fixed, so a run that died before its cleanup would leave rows with the
  // same names and the next run would find the older ones first. Clear them before seeding.
  const stale = await prisma.shops.findMany({
    where: { name: { in: [NARROW_SHOP, WIDE_SHOP] } },
    select: { id: true },
  });
  if (stale.length) {
    const ids = stale.map((shop) => shop.id);
    await prisma.orders.deleteMany({ where: { shopId: { in: ids } } });
    await prisma.shops.deleteMany({ where: { id: { in: ids } } });
  }
  const adminEmail = `orders-actions-${run}@bingo.test`;
  const admin = await prisma.users.create({
    data: {
      name: "Orders Actions Admin",
      email: adminEmail,
      phone: freshPhone(),
      password: await bcrypt.hash(PASSWORD, 10),
      role: "admin",
    },
  });
  seeded.users.push(admin.id);
  const buyer = await prisma.users.create({
    data: {
      name: BUYER_NAME,
      email: `orders-actions-buyer-${run}@bingo.test`,
      phone: freshPhone(),
      password: await bcrypt.hash(PASSWORD, 10),
      role: "user",
    },
  });
  seeded.users.push(buyer.id);
  await seedShop(NARROW_SHOP, "narrow", buyer.id);
  await seedShop(WIDE_SHOP, "wide", buyer.id);
  return adminEmail;
}

async function cleanup() {
  if (seeded.orders.length) await prisma.orders.deleteMany({ where: { id: { in: seeded.orders } } });
  if (seeded.shops.length) await prisma.shops.deleteMany({ where: { id: { in: seeded.shops } } });
  if (seeded.sellers.length) await prisma.sellers.deleteMany({ where: { id: { in: seeded.sellers } } });
  if (seeded.users.length) await prisma.users.deleteMany({ where: { id: { in: seeded.users } } });
}

/** The numbers the assertions are read from, taken inside the page. */
const measure = (shopName) =>
  (() => {
    const rows = Array.from(document.querySelectorAll("tbody tr"));
    const row = rows.find((tr) => (tr.innerText || "").includes(shopName));
    if (!row) return { row: false };
    const table = row.closest("table");
    const container = table ? table.parentElement : null;
    if (!container) return { row: true, container: false };
    // The Actions cell is the last one, and its first button is the control the row is about.
    const cells = Array.from(row.querySelectorAll("td"));
    const actionsCell = cells[cells.length - 1];
    const button = actionsCell ? actionsCell.querySelector("button") : null;
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const computed = getComputedStyle(container);
    const before = {
      container: box(container),
      // The signal, as the browser resolved it. A class name proves nothing here: the shadow is an
      // inline style, and its alphas are what make it readable.
      backgroundImage: computed.backgroundImage,
      shadowAlpha: Math.max(
        0,
        ...(computed.backgroundImage.match(/rgba?\([^)]*\)/g) || []).map((stop) => {
          const parts = stop.replace(/[^0-9.,]/g, "").split(",");
          return parts.length === 4 ? Number(parts[3]) : 1;
        }),
      ),
      scrollWidth: container.scrollWidth,
      clientWidth: container.clientWidth,
      scrollLeft: container.scrollLeft,
      button: button ? box(button) : null,
      buttonLabel: button ? (button.innerText || "").trim() : null,
    };
    // Scroll to the end, which is the action the fix makes discoverable, then measure again and ask
    // what is under the button's centre.
    container.scrollLeft = container.scrollWidth;
    const after = button ? box(button) : null;
    const hit = after
      ? (() => {
          const x = (after.left + after.right) / 2;
          const y = (after.top + after.bottom) / 2;
          const el = document.elementFromPoint(x, y);
          return { x, y, inButton: Boolean(el && (el === button || button.contains(el))) };
        })()
      : null;
    return { row: true, container: true, before, after, hit, cells: cells.length };
  })();

/**
 * Write one of the frames, and fail if it does not write.
 *
 * These pictures are this case's evidence: the at-rest frame is the one that did not exist before,
 * and a post-scroll frame on its own reads as the opposite of the defect. A run that cannot produce
 * them must fail and say which frame it was - a green with no picture is compatible with the absence
 * of the evidence, which is the failure mode this case exists to remove.
 */
async function writeFrame(page, path) {
  try {
    await page.screenshot({ path, fullPage: true });
  } catch (error) {
    throw new Error(
      `the frame ${path} did not write: ${error.message}. The frames are the evidence this case produces, so a run without them fails rather than passing.`,
      { cause: error },
    );
  }
}

/**
 * Narrow the list to one of this fixture's rows before measuring, and wait until the page shows only
 * that row.
 *
 * The table's width is driven by its widest row, and the page a stack carries may hold orders left by
 * earlier scripts in the same job. Without this the number reported is partly a measurement of
 * whatever else was on the page. The two search terms are disjoint, so each measurement sees exactly
 * one of the two seeded rows.
 */
async function pinToRow(page, width, shopName) {
  const search = page.getByPlaceholder("Search by full order ID, shop, or buyer...");
  await search.fill(shopName);
  const deadline = Date.now() + 45000;
  for (;;) {
    const rows = await page
      .evaluate(() => Array.from(document.querySelectorAll("tbody tr")).map((tr) => tr.innerText || ""))
      .catch(() => []);
    if (rows.length === 1 && rows[0].includes(shopName)) return rows.length;
    if (Date.now() > deadline) {
      throw new Error(
        `at ${width}px the list never narrowed to the ${shopName.slice(0, 24)}... row after 45s: ${rows.length} row(s) drawn, ${rows.filter((text) => text.includes(shopName)).length} of them this row. That is the page's own state, not a measurement.`,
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
    await stubGeo(ctx);
    const adminSession = await adminSignIn({ gateway: GATEWAY, email: adminEmail, password: PASSWORD, ip: freshIp() });
    await ctx.addCookies(adminSession.cookies);
    const page = await ctx.newPage();

    const failures = [];
    const report = [];
    for (const testCase of CASES) {
      const { width, shop, label, expect } = testCase;
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(`${ADMIN_UI}/dashboard/orders`, { waitUntil: "domcontentloaded", timeout: 60000 });
      const pinned = await pinToRow(page, width, shop);
      // A webfont that settles after the measure moves a boundary by a pixel, which reads as a layout
      // regression that is not there. Fonts, then two frames, then measure.
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

      await writeFrame(page, `${OUT}/orders-actions-${width}-${label}-at-rest.png`);
      const measured = await page.evaluate(measure, shop);
      await writeFrame(page, `${OUT}/orders-actions-${width}-${label}-scrolled.png`);

      const at = `at ${width}px, the ${label} row`;
      if (!measured.row) {
        failures.push(`${at}: the seeded row is not on the page, so this case measured nothing`);
        report.push({ width, label, measured });
        continue;
      }
      if (!measured.container) {
        failures.push(`${at}: the row has no table container, so there is nothing to measure against`);
        report.push({ width, label, measured });
        continue;
      }
      const { before, after, hit } = measured;
      const overflows = before.scrollWidth > before.clientWidth + 1;
      report.push({ width, label, pinned, overflows, ...measured });

      if (!before.button) {
        failures.push(`${at}: the Actions cell carries no button, so the control the row is about is missing`);
        continue;
      }
      if (expect === "fits") {
        // A real assertion: this row must not be clipped at these widths, and a change that makes the
        // table overflow here has broken something the row is not about.
        if (overflows) {
          failures.push(
            `${at}: the table is ${before.scrollWidth}px of content in a ${before.clientWidth}px card, so this row is clipped where it should fit`,
          );
        }
      } else {
        // The row's own width drives this. If it ever stops overflowing, the fixture has stopped
        // reproducing the defect and the case needs rewriting rather than passing quietly.
        if (!overflows) {
          failures.push(
            `${at}: the table fits here (${before.scrollWidth}px in ${before.clientWidth}px), so the row's premise no longer holds - the case needs rewriting, not a green`,
          );
        }
        if (testCase.shadow) {
          // The fix: the edge shadow is present and strong enough to read. Weakening the alphas back
          // to a wash reds this line, which is the mutation the row asks for.
          if (!/gradient/.test(before.backgroundImage)) {
            failures.push(`${at}: the container draws no edge shadow at all (background-image ${before.backgroundImage}) - a region that scrolls looks static`);
          } else if (before.shadowAlpha < 0.3) {
            failures.push(
              `${at}: the edge shadow is drawn but too faint to read - its strongest stop is ${before.shadowAlpha} alpha, and a wash of that strength is what the row was filed about`,
            );
          }
        }
      }
      // After scrolling to the end the button must be inside the container's box, and a click at its
      // centre must land on it. This is the pair the verifier measured failing before the fix.
      const inside =
        after &&
        after.left >= before.container.left - 1 &&
        after.right <= before.container.right + 1 &&
        after.width > 0;
      if (!inside) {
        failures.push(
          `${at}: after scrolling to the end the Actions button is still outside the card (button ${Math.round(after ? after.left : 0)}..${Math.round(after ? after.right : 0)} against container ${Math.round(before.container.left)}..${Math.round(before.container.right)})`,
        );
      }
      if (!hit || !hit.inButton) {
        failures.push(
          `${at}: a point at the centre of the Actions button ("${before.buttonLabel}") lands on something else - the control is visible but not pressable`,
        );
      }
      console.log(
        `${at}: content ${before.scrollWidth} in ${before.clientWidth} (${overflows ? "overflows" : "fits"}), shadow alpha ${before.shadowAlpha}, button inside after scroll: ${Boolean(inside)}, pressable: ${Boolean(hit && hit.inButton)}`,
      );
    }

    fs.writeFileSync(
      `${OUT}/orders-actions-column.json`,
      JSON.stringify({ seeded, cases: CASES.map(({ width, label, expect }) => ({ width, label, expect })), report, failures }, null, 2),
    );
    console.log(`orders actions column: ${CASES.length} cases, ${failures.length} finding(s)`);
    for (const failure of failures) console.error(`  ${failure}`);
    if (failures.length) process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    await cleanup().catch((error) => console.error(`cleanup: ${error.message}`));
    // In the finally, so the number is printed on a run that threw as well as a clean one.
    console.log(geoSummary());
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
