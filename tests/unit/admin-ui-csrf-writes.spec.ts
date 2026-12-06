// Row 299: the admin app's user and seller actions moved from bare axios with an
// absolute URL to the shared instance. What matters is not that the call is made -
// it is that the request carries X-CSRF-Token and a path relative to the
// instance's base URL, which is what the admin service now requires of every write
// it guards. A wrong instance, a dropped header or a full URL turns a working
// button into a 403 nobody notices until an admin tries to block someone.
//
// The instance itself cannot be driven end to end here: it hands every request to
// requestManager, which loads the configured instance with a dynamic import that
// this jest environment refuses. So the two halves are checked where they live -
// the header rule through csrfHeadersFor, which is what the interceptor calls, and
// the interceptor's call to it by reading the file, because a source assertion is
// what fails when someone deletes the line.
import fs from "fs";
import path from "path";
import { csrfHeadersFor, CSRF_HEADER } from "@packages/libs/auth/csrf-client";

const ROOT = path.resolve(__dirname, "../..");

const setCookie = (cookie: string) => {
  (globalThis as any).document = { cookie };
};

const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");

afterEach(() => {
  delete (globalThis as any).document;
});

describe("the token the admin app sends", () => {
  it("is the admin cookie's, on every state-changing method", () => {
    setCookie("admin_csrf_token=admin-token");

    for (const method of ["post", "put", "patch", "delete", "POST"]) {
      expect(csrfHeadersFor("admin", method)).toEqual({ [CSRF_HEADER]: "admin-token" });
    }
  });

  it("is not sent on a read", () => {
    setCookie("admin_csrf_token=admin-token");

    expect(csrfHeadersFor("admin", "get")).toEqual({});
    expect(csrfHeadersFor("admin", "GET")).toEqual({});
  });

  it("falls back to another app's token when this app has none, so a shared browser still writes", () => {
    // The admin app on a machine where a buyer is signed in has no admin token of
    // its own. The server accepts a token only for a session the request presents,
    // and the refresh route takes any of them.
    setCookie("csrf_token=buyer-token");

    expect(csrfHeadersFor("admin", "post")).toEqual({ [CSRF_HEADER]: "buyer-token" });
  });
});

describe("the instance that carries it", () => {
  it("attaches the admin token to every state-changing request", () => {
    const source = read("apps/admin-ui/src/utils/axiosInstance.tsx");

    // The request interceptor, and the retry that re-sends after a 403 - both have
    // to name the admin role, or the header arrives as the buyer's or not at all.
    expect(source).toMatch(/csrfHeadersFor\(\s*['"]admin['"]\s*,\s*config\.method\s*\)/);
    expect(source).toMatch(/csrfHeadersFor\(\s*['"]admin['"]\s*,\s*originalRequest\.method\s*\)/);
    expect(source).toContain("CSRF_HEADER");
  });
});

// The call sites themselves: the header can only arrive if the write goes through
// the instance, and these two files are the ones that used to reach the service
// with a cookie and no header.
describe("the admin call sites that moved", () => {
  const files = [
    "apps/admin-ui/src/app/dashboard/users/page.tsx",
    "apps/admin-ui/src/app/dashboard/withdraw/page.tsx",
  ];

  it.each(files)("%s makes no write on bare axios", (file) => {
    expect(read(file)).not.toMatch(/axios\.(post|put|patch|delete)\(/);
  });

  it.each(files)("%s sends every write to a relative path on the instance", (file) => {
    const writes = [
      ...read(file).matchAll(/axiosInstance\.(post|put|patch|delete)\(\s*\n\s*`([^`]+)`/g),
    ].map((match) => match[2]);

    expect(writes.length).toBeGreaterThan(0);
    for (const url of writes) {
      expect(url.startsWith("/admin/api")).toBe(true);
      expect(url).not.toContain("NEXT_PUBLIC_SERVER_URI");
    }
  });
});
