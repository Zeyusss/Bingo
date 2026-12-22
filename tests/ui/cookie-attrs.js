// One cookie as a line for the failure block: every attribute that decides whether a request could
// have carried a session, and never a value.
//
// A cookie value is a session token. An annotation is published and an artifact is retained, so a
// diagnostic that printed one would leak a credential to explain a red - and the line says so in its
// own text, so a reader knows the omission is deliberate.
//
// It lives here rather than inline in click-flows.mjs because that file runs its flows when
// imported: a case that imported it would launch a browser and a database instead of testing the
// report. This module is the part that can be driven.
const describeCookie = ({ name, domain, path, expires, httpOnly, secure, sameSite }) => {
  // `expires` is seconds since the epoch, and -1 means a session cookie. A value that is not a
  // number at all is printed as it arrived rather than thrown on: `new Date(undefined * 1000)`
  // raises a RangeError, and inside the caller's try that would discard the whole section and print
  // "(none)" for every cookie because one of them was malformed.
  let when;
  if (expires === -1) when = "session";
  else if (typeof expires === "number" && Number.isFinite(expires)) when = new Date(expires * 1000).toISOString();
  else when = `unreadable(${String(expires)})`;
  return `${name} (domain=${domain} path=${path} expires=${when} httpOnly=${httpOnly} secure=${secure} sameSite=${sameSite})`;
};

// CommonJS on purpose: jest cannot `require` an .mjs under this Node, and a case that drives this
// formatter is the point of the module being separate from click-flows.mjs at all.
module.exports = { describeCookie };
