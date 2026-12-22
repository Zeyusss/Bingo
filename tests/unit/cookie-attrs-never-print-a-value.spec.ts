// The cookie line names attributes and never a value, driven rather than grepped.
//
// The source pin in click-flow-failure-block-names-what-it-saw.spec.ts refuses one spelling: a
// destructure that starts printing `value`, or a map that formats `cookie.value`, would not red it.
// This drives the formatter with a cookie that carries a value, so any spelling that prints it reds
// here.
const { describeCookie } = require("../../tests/ui/cookie-attrs.js");

describe("one cookie, as the failure block prints it", () => {
  it("prints every attribute and not the value", () => {
    const line = describeCookie({
      name: "access_token",
      value: "SECRET-TOKEN-abc123",
      domain: "localhost",
      path: "/",
      expires: 1798761600,
      httpOnly: true,
      secure: false,
      sameSite: "Lax",
    });

    expect(line).toContain("access_token");
    expect(line).toContain("domain=localhost");
    expect(line).toContain("path=/");
    expect(line).toContain("httpOnly=true");
    expect(line).toContain("secure=false");
    expect(line).toContain("sameSite=Lax");
    expect(line).toContain("expires=");
    // The whole point: the value is not in the line, in any position.
    expect(line).not.toContain("SECRET-TOKEN-abc123");
    expect(line).not.toContain("value=");
  });

  it("says session for a cookie with no expiry", () => {
    expect(describeCookie({ name: "a", domain: "d", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" })).toContain("expires=session");
  });

  it("prints an unreadable expiry rather than throwing, so one bad cookie cannot discard the section", () => {
    // `new Date(undefined * 1000).toISOString()` raises RangeError, and inside the caller's try that
    // would print "(none)" for every cookie because one of them was malformed.
    const line = describeCookie({ name: "a", domain: "d", path: "/", expires: undefined, httpOnly: true, secure: false, sameSite: "Lax" });
    expect(line).toContain("expires=unreadable(undefined)");
  });
});
