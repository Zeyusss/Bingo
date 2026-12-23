// The admin orders table at a 1280 window: the region scrolls and reads as static.
//
// Why this file exists (row 3829): at 1280 the table is 993px of content inside an 886px card, so the
// Actions column is cut and its labels break mid-word. The column is reachable - scrolled to the end
// of the container, the button sits inside it and a click at its centre lands on the button - but
// nothing on the screen says there is more table past the card's edge. The defect is the missing
// signal, not an unreachable control.
//
// A unit spec cannot hold this: jsdom lays nothing out, so the numbers above are a browser's. What a
// unit case could pin is a class name, and the class name can stay while the outcome breaks - change
// the padding, add a column, or let the platform's overlay scrollbars come back, and the table clips
// again with every class assertion still passing. So the case is this measurement.
//
// The fix this file guards: the shared table's edge shadow, made strong enough to read. The shadow
// was already drawn whenever the table overflowed, at a ten-percent wash over white that faded over
// 40px - present, and too faint to be an affordance. A scrollbar cannot carry the signal instead:
// headless Chromium draws overlay scrollbars that take no space and appear only while scrolling,
// which is the platform behaviour that produced the row.
//
// What is asserted at each width:
//   1. the seeded order's row is on the page at all (otherwise the width measured nothing);
//   2. at 1440 the table does not overflow - the control;
//   3. at 1280 the table does overflow, and the container's computed background carries the edge
//      shadow with its strongest stop at an alpha of at least 0.3 - the signal as the browser
//      resolved it, not a class name;
//   4. at 1280 and 1024, after scrolling the container to its end, the Actions button is inside the
//      container's box and `elementFromPoint` at its centre lands on the button.
//
// 0.3 is a floor, not the claim. It is there so a gradient that is present and faint reds; whether a
// person reads the edge as a shadow is a picture, and the screenshot this file writes at each width
// is where that is judged. A one-pixel band at 0.32 would pass the number and fail the eye, and the
// number is not pretending otherwise.
//
// 1440 is the control: a red there means the measurement or the build is wrong rather than the layout.

import { createRequire } from "module";
import fs from "fs";
import { adminSignIn } from "../e2e/admin-factor.mjs";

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
// This script seeds and removes rows on the stack it points at, so the name has to say it is a
// test database before the first write.
assertTestDatabase(process.env.DATABASE_URL, "tests/ui/orders-actions-column.mjs");

const run = Date.now().toString(36);
const PASSWORD = "Passw0rdTest1";
// The fixture's strings are fixed, not suffixed with the run id. The row's width is driven by its
// longest cell, so a name that changes every run makes the measured overflow depend on which machine
// seeded it - two runs of this file measured 993 and 934 for the same 886px card. Only the columns
// that must be unique per run (email, phone, slug) carry the run id.
const SHOP_NAME = "Actions Column Shop";
const BUYER_NAME = "Sami Buyer";
let phoneSeq = 0;
const freshPhone = () => String(2010000000000 + (Date.now() % 10000000) * 10 + phoneSeq++);
let ipCounter = 700;
const freshIp = () => `10.34.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`;

// 1280 is the width the row was measured at and the width the fix has to hold. 1440 is the control.
// 1024 is a second width where the table overflows, kept because reachability has to hold at more
// than one width - a rule that holds at one width is not a rule.
const WIDTHS = [1440, 1280, 1024];

const seeded = { users: [], sellers: [], shops: [], orders: [] };

async function seed() {
  // The shop name is fixed, so a run that died before its cleanup would leave a row with the same
  // name and the next run would find the older one first. Clear it before seeding rather than
  // accumulating rows this check then measures at random.
  const stale = await prisma.shops.findMany({ where: { name: SHOP_NAME }, select: { id: true } });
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
  const seller = await prisma.sellers.create({
    data: {
      name: `Orders Actions Seller ${run}`,
      email: `orders-actions-seller-${run}@bingo.test`,
      phone_number: freshPhone(),
      country: "EG",
      password: await bcrypt.hash(PASSWORD, 10),
      isVerified: true,
      verificationStatus: "Approved",
    },
  });
  seeded.sellers.push(seller.id);
  const shop = await prisma.shops.create({
    data: {
      name: SHOP_NAME,
      slug: `oa-${run}`,
      address: "1 Test St",
      category: [],
      socialLinks: [],
      sellerId: seller.id,
    },
  });
  seeded.shops.push(shop.id);
  // The list reads createdAt desc with a 20-row page, so a stamp in the future puts this row first
  // and the page a browser shows is the page it is on. `notifiedAt` empty with a paid status is the
  // shape that draws both buttons in the Actions cell - the widest this column gets, and therefore
  // the shape the row was measured on.
  const order = await prisma.orders.create({
    data: {
      status: "Paid",
      shopId: shop.id,
      userId: buyer.id,
      total: 487,
      paymentMethod: "Credit Card",
      notifiedAt: null,
      isDeleted: false,
      createdAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
  });
  seeded.orders.push(order.id);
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
      // inline style, and its alphas are what make it readable. The case reads the computed value
      // and the strongest alpha in it, so a gradient that is present but too faint fails.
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
      offsetHeight: container.offsetHeight,
      clientHeight: container.clientHeight,
      scrollLeft: container.scrollLeft,
      button: button ? box(button) : null,
      buttonLabel: button ? (button.innerText || "").trim() : null,
    };
    // Scroll to the end, which is the action the fix makes discoverable, then measure again and ask
    // what is under the button's centre: the point the verifier found landing on the container.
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
 * Narrow the list to this script's own rows before measuring.
 *
 * The table's width is driven by its widest row, and the page a stack carries may hold orders left by
 * earlier scripts in the same job - which is why two runs measured 993 and 934 for the same 886px
 * card with identical seeded strings. The page's search is a server-side filter, so typing the shop
 * name leaves only rows that match it, and the width measured is the width of this fixture.
 */
async function pinToSeededRows(page, width) {
  const search = page.getByPlaceholder("Search by full order ID, shop, or buyer...");
  await search.fill(SHOP_NAME);
  // The page debounces the term by 300ms and the answer is a fresh read, so wait for the list to
  // come back carrying only this script's rows rather than for a fixed delay.
  const deadline = Date.now() + 45000;
  for (;;) {
    const rows = await page
      .evaluate(() => Array.from(document.querySelectorAll("tbody tr")).map((tr) => tr.innerText || ""))
      .catch(() => []);
    if (rows.length > 0 && rows.every((text) => text.includes(SHOP_NAME))) return rows.length;
    if (Date.now() > deadline) {
      throw new Error(
        `at ${width}px the list never narrowed to the seeded rows after 45s: ${rows.length} row(s) drawn, ${rows.filter((t) => t.includes(SHOP_NAME)).length} of them this script's. That is the page's own state, not a measurement.`,
      );
    }
    await new Promise((done) => setTimeout(done, 500));
  }
}

/**
 * Write one of the two frames, and fail if it does not write.
 *
 * These pictures are this case's evidence: the at-rest frame is the one that did not exist before,
 * and every earlier image was post-scroll and read as the opposite of the defect. A run that cannot
 * produce them must fail and say which frame it was - a green with no picture is compatible with the
 * absence of the evidence, which is the failure mode this cut exists to remove.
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

async function waitForSeededRow(page, width) {
  const deadline = Date.now() + 45000;
  for (;;) {
    const drawn = await page
      .evaluate(() => Array.from(document.querySelectorAll("tbody tr")).map((tr) => tr.innerText || ""))
      .catch(() => []);
    if (drawn.some((text) => text.includes(SHOP_NAME))) return;
    if (Date.now() > deadline) {
      const seen = drawn.length
        ? drawn.map((text) => `"${text.replace(/\s+/g, " ").slice(0, 90)}"`).join(" / ")
        : "no rows at all";
      throw new Error(
        `at ${width}px the orders list never drew the seeded row after 45s. What it drew instead: ${seen}. That is the page's own state, not a measurement - a row reading "Loading orders..." is a read still in flight, a banner is a refused read, and no rows at all is neither.`,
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
    const adminSession = await adminSignIn({ gateway: GATEWAY, email: adminEmail, password: PASSWORD, ip: freshIp() });
    await ctx.addCookies(adminSession.cookies);
    const page = await ctx.newPage();

    const failures = [];
    const report = [];
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(`${ADMIN_UI}/dashboard/orders`, { waitUntil: "domcontentloaded", timeout: 60000 });
      await waitForSeededRow(page, width);
      // Pinned to this fixture's rows before anything is measured: see pinToSeededRows for why the
      // widest row on the page decides the number this case reports.
      const pinnedRows = await pinToSeededRows(page, width);
      // A webfont that settles after the measure moves a boundary by a pixel, which reads as a
      // layout regression that is not there. Fonts, then two frames, then measure.
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

      // Two frames, labelled, because one frame of the scrolled state reads as the opposite of the
      // defect: after a scroll to the end the LEFT is clipped and the Actions column is fully
      // visible, which is normal for a scrolled table and is not what an admin arrives at. The
      // resting frame is the one the row is about.
      await writeFrame(page, `${OUT}/orders-actions-${width}-at-rest.png`);
      const measured = await page.evaluate(measure, SHOP_NAME);
      await writeFrame(page, `${OUT}/orders-actions-${width}-scrolled.png`);

      const label = `at ${width}px`;
      if (!measured.row) {
        failures.push(`${label}: the seeded order's row is not on the page, so this width measured nothing`);
        report.push({ width, measured });
        continue;
      }
      if (!measured.container) {
        failures.push(`${label}: the row has no table container, so there is nothing to measure against`);
        report.push({ width, measured });
        continue;
      }
      const { before, after, hit } = measured;
      const overflows = before.scrollWidth > before.clientWidth + 1;
      report.push({ width, pinnedRows, overflows, ...measured });

      if (!before.button) {
        failures.push(`${label}: the Actions cell carries no button, so the control the row is about is missing`);
        continue;
      }
      if (width === 1440) {
        // The control: the table fits, so there is nothing to signal and nothing to cut.
        if (overflows) {
          failures.push(
            `${label} (the control): the table is clipped here too (${before.scrollWidth}px in ${before.clientWidth}px), which is not what this width was chosen to show`,
          );
        }
      } else {
        // The row's state: the table is wider than the card. If that ever stops being true, the case
        // is measuring something other than the row and should be rewritten rather than passing.
        if (!overflows) {
          failures.push(
            `${label}: the table fits here (${before.scrollWidth}px in ${before.clientWidth}px), so the row's premise no longer holds - the case needs rewriting, not a green`,
          );
        }
        if (width === 1280) {
          // The fix: the edge shadow is present and strong enough to read. Weakening the alphas
          // back to a wash reds this line, which is the mutation the row asks for.
          if (!/gradient/.test(before.backgroundImage)) {
            failures.push(`${label}: the container draws no edge shadow at all (background-image ${before.backgroundImage}) - a region that scrolls looks static`);
          } else if (before.shadowAlpha < 0.3) {
            failures.push(
              `${label}: the edge shadow is drawn but too faint to read - its strongest stop is ${before.shadowAlpha} alpha, and a wash of that strength is what the row was filed about`,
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
          `${label}: after scrolling to the end the Actions button is still outside the container (button ${Math.round(after ? after.left : 0)}..${Math.round(after ? after.right : 0)} against container ${Math.round(before.container.left)}..${Math.round(before.container.right)})`,
        );
      }
      if (!hit || !hit.inButton) {
        failures.push(
          `${label}: a point at the centre of the Actions button ("${before.buttonLabel}") lands on something else - the control is visible but not pressable`,
        );
      }
      console.log(
        `${label}: content ${before.scrollWidth} in ${before.clientWidth} (${overflows ? "overflows" : "fits"}), shadow alpha ${before.shadowAlpha}, button inside after scroll: ${Boolean(inside)}, pressable: ${Boolean(hit && hit.inButton)}`,
      );
    }

    fs.writeFileSync(
      `${OUT}/orders-actions-column.json`,
      JSON.stringify({ seeded, widths: WIDTHS, report, failures }, null, 2),
    );
    console.log(`orders actions column: ${WIDTHS.length} widths, ${failures.length} finding(s)`);
    for (const failure of failures) console.error(`  ${failure}`);
    if (failures.length) process.exitCode = 1;
  } finally {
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
