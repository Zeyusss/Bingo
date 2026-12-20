// The admin sign-in is two steps, and these harnesses sign in through the API before handing
// the cookies to a browser.
//
// The password answers with a single-use challenge cookie and no session; a fresh admin is then
// shown a key once and enrols, and every later sign-in enters a code. This does both the way the
// page does them, through the same routes the browser calls, and returns the cookie jar plus the
// key so a caller can enter a code later if it needs one.
import { totp } from "./totp.mjs";

export const adminSignIn = async ({ gateway, email, password, ip }) => {
  const cookies = {};
  const header = () =>
    Object.entries(cookies)
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");

  const post = async (path, body) => {
    const res = await fetch(`${gateway}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(ip ? { "x-forwarded-for": ip } : {}),
        ...(header() ? { cookie: header() } : {}),
      },
      body: JSON.stringify(body ?? {}),
    });
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (!value || /expires=thu, 01 jan 1970/i.test(line)) delete cookies[name];
      else cookies[name] = value;
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text.slice(0, 200) };
    }
    return { status: res.status, json, text };
  };

  const login = await post("/api/login-admin", { email, password });
  if (login.status !== 200) throw new Error(`login-admin answered ${login.status}: ${login.text.slice(0, 150)}`);

  let secret = null;
  if (login.json?.mfaEnrolmentRequired) {
    const start = await post("/api/admin-mfa/enrol/start", {});
    if (start.status !== 200 || typeof start.json?.secret !== "string") {
      throw new Error(`admin-mfa enrol start answered ${start.status}: ${start.text.slice(0, 150)}`);
    }
    secret = start.json.secret;
    const confirm = await post("/api/admin-mfa/enrol/confirm", { code: totp(secret) });
    if (confirm.status !== 200) {
      throw new Error(`admin-mfa enrol confirm answered ${confirm.status}: ${confirm.text.slice(0, 150)}`);
    }
  } else if (login.json?.mfaRequired) {
    // An admin this run did not enrol. Nothing here can guess the key, and inventing a bypass
    // would make the harness pass without the factor, so it says so.
    throw new Error(`the admin ${email} already has a factor and this harness has no key for it`);
  }

  const entries = Object.entries(cookies).map(([name, value]) => ({
    name,
    value,
    domain: "localhost",
    path: "/",
  }));
  if (!entries.some((cookie) => /access_token|admin_access_token/.test(cookie.name))) {
    throw new Error("admin sign-in left no access token cookie");
  }
  return { cookies: entries, secret };
};
