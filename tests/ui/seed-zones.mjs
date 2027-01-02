// The delivery table a checkout needs, seeded through the product's own route.
//
// A checkout refuses with 422 `shipping_zone_unpriced` when the address's zone carries no price, and
// a fresh environment prices none of the zones - the right answer for a deployment, and the wrong one
// for a suite that has to reach the payment step. #3267 taught the e2e flows to seed the table and
// price one zone; the browser harnesses have their own setup and were left unseeded, so on 1 January
// the ui-flows job reached a checkout it could not place and reported three blocking steps.
//
// The seed is the product's own (POST /admin/api/shipping-zones/seed) as the admin who has just
// signed in and stepped up, so the rows are the ones SHIPPING_ZONE_SEED defines and no second copy of
// the table lives in a harness. One zone is then priced - Greater Cairo, which covers Cairo, where
// every fixture address is. The figure is a fixture for this environment and not a tariff: the seed
// ships every zone unpriced on purpose, because a price invented in code is charged to buyers as if
// an admin had chosen it. Every other zone stays unpriced, so a case that wants the refusal still has
// a destination to ask about.
import { adminSignIn } from "../e2e/admin-factor.mjs";
import { totp } from "../e2e/totp.mjs";

export const ZONE_PRICE_MINOR = 5000; // 50.00 EGP, in this environment only.

/**
 * Seed the zone table and price Greater Cairo, as the admin `email`/`password` describe.
 *
 * Throws on anything but the state it set out to reach, so a harness cannot go on to a checkout that
 * will refuse for a reason this function was supposed to remove.
 */
export const seedZones = async ({ gateway, email, password, ip }) => {
  // The sign-in is `tests/e2e/admin-factor.mjs`, the module the e2e harnesses already use: the
  // password answers with a challenge cookie, a fresh admin enrols its authenticator and gets a key
  // back, and the cookie jar comes out in the shape both callers need.
  const { cookies, secret } = await adminSignIn({ gateway, email, password, ip });
  const jar = new Map(cookies.map((cookie) => [cookie.name, cookie.value]));
  const header = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");

  const call = async (method, path, body) => {
    const csrf = jar.get("admin_csrf_token");
    const res = await fetch(`${gateway}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(ip ? { "x-forwarded-for": ip } : {}),
        cookie: header(),
        // The header a browser client sends, from the cookie the server set: without it every write
        // below is refused with a session and no token.
        ...(csrf && !["GET", "HEAD"].includes(method) ? { "x-csrf-token": csrf } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (!value || /expires=thu, 01 jan 1970/i.test(line)) jar.delete(name);
      else jar.set(name, value);
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  };

  // The read the admin UI's first page load does. It is what issues the CSRF cookie, and it is also
  // the answer that says the session is live rather than merely present.
  const me = await call("GET", "/api/logged-in-admin");
  if (![200, 201].includes(me.status)) throw new Error(`logged-in-admin answered ${me.status}: ${me.text.slice(0, 150)}`);
  if (!jar.get("admin_csrf_token")) {
    throw new Error("the admin sign-in issued no CSRF cookie, so none of the writes below could be made");
  }

  // A code entered inside the window the money routes accept, entered through the route the dialog
  // uses. `secret` is null only for an admin that already had a factor this harness cannot answer
  // for, and `adminSignIn` throws on that case rather than getting here.
  if (secret) {
    const stepped = await call("POST", "/api/admin-mfa/step-up", { code: totp(secret) });
    if (stepped.status !== 200) throw new Error(`admin-mfa step-up answered ${stepped.status}: ${stepped.text.slice(0, 150)}`);
  }

  const seeded = await call("POST", "/admin/api/shipping-zones/seed", {});
  if (seeded.status !== 200) throw new Error(`shipping-zones seed answered ${seeded.status}: ${seeded.text.slice(0, 150)}`);
  const problems = seeded.json?.problems;
  if (Array.isArray(problems) && problems.length > 0) {
    throw new Error(`the zone seed has problems: ${JSON.stringify(problems).slice(0, 300)}`);
  }

  const priced = await call("PATCH", "/admin/api/shipping-zones/greater-cairo/rate", { rateType: "flat", rateValue: ZONE_PRICE_MINOR });
  if (priced.status !== 200) throw new Error(`pricing greater-cairo answered ${priced.status}: ${priced.text.slice(0, 150)}`);
  if (priced.json?.rateValue !== ZONE_PRICE_MINOR) throw new Error(`the rate did not land: ${priced.json?.rateValue}`);

  // The key is returned, not used and dropped. Enrolling here is what makes the caller's browser
  // sign-in meet the code step instead of the enrolment screen - a screen that shows the key once -
  // so a caller that does not seed its own copy of this from here has thrown away the only key the
  // run will ever have, and the browser then asks for a code nothing can compute. That is exactly
  // what happened on 1 January: both harnesses failed with "the page asked for a code but this run
  // never captured the admin's key".
  return { seeded: true, pricedMinor: ZONE_PRICE_MINOR, secret };
};
