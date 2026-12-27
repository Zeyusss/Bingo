// The two geo-IP lookups the storefront makes, answered by the harness instead of by the internet.
//
// apps/user-ui/src/hooks/useLocationTracking.tsx asks ipwho.is for the visitor's country and city,
// falls back to ipapi.co, and stores whatever comes back for twenty days. The browser checks ran
// against those two public endpoints, so a runner whose shared address was rate-limited turned a
// required check red on pages the cut never touched: #2100's run 50229292891 recorded
// `http 429 GET https://ipwho.is/` and a CORS refusal on ipapi.co/json as ten blocking entries,
// #2114 had 38 of 77 steps erroring on the same 429 and then all 77 pass on a re-run of the same
// head, and #2116 hit the same class an hour later. None of those steps was about geolocation, and
// nothing in the repository could make the call succeed: the check was measuring someone else's
// quota.
//
// So both hosts are answered here, in the page, before the request leaves the browser. Every
// browser context the checks create installs this - `stubGeo`, below, is called beside each
// `newContext` in tests/ui - and tests/unit/ui-geo-stub.spec.ts holds both halves: it reads the
// hosts out of the hook and requires this file to cover every one, and it scans tests/ui for a
// context created without the stub.
//
// The body is the fields the hook reads, not a captured payload. A capture would carry the address
// and coordinates of whoever recorded it, which is not this repository's business and not stable
// across runners, and the hook reads exactly two things: `success`, `country` and `city` from
// ipwho.is, `country_name` and `city` from ipapi.co. Everything else in a real response is unread
// by any page. Cairo is the fixture's city because the marketplace is Cairo - the same reason the
// date formatters in packages/utils read the day in that zone.
const GEO_BODIES = {
  "ipwho.is": {
    success: true,
    country: "Egypt",
    city: "Cairo",
    country_code: "EG",
    latitude: 30.0626,
    longitude: 31.2497,
    type: "IPv4",
  },
  "ipapi.co": {
    country_name: "Egypt",
    city: "Cairo",
    country_code: "EG",
    latitude: 30.0626,
    longitude: 31.2497,
  },
};

const GEO_HOSTS = Object.keys(GEO_BODIES);

// What the stub actually answered, per host, for this run.
//
// Counted in the fulfil handler and nowhere else. That is the whole point: a count taken at
// install time says a route was registered, which is the claim this file already makes, while a
// count taken here says the route matched a request the page really made. A stub that installs
// and never fires - installed after the first navigation, or matching a shape the browser does
// not send - leaves these at zero, and zero is a line a reader sees rather than a silence.
//
// It is also the only evidence available: the harness records a response only when it is a 400 or
// worse and a request only when it fails, so a geo lookup answering 200 writes nothing anywhere.
// The CI lane measured that on b4653082, where the dependency is live: zero occurrences of either
// host in the whole ui-flows log. A log that cannot see the dependency while it is live cannot
// show it gone, so the count has to come from the stub's side.
const geoFulfilled = { "ipwho.is": 0, "ipapi.co": 0 };

const hostOf = (url) => {
  try {
    return new URL(typeof url === "string" ? url : url.url ?? String(url)).hostname;
  } catch {
    return null;
  }
};

// Hostname equality, not a substring or a glob: a pattern like `**/ipwho.is/**` also matches a
// page's own path that happens to contain the name, and a route that swallows a request it should
// not have let through is a worse defect than the flake this replaces.
const isGeoUrl = (url) => GEO_HOSTS.includes(hostOf(url));

const geoBodyFor = (url) => GEO_BODIES[hostOf(url)] ?? null;

/** A snapshot of what has been answered, so a caller reads a value rather than the live object. */
const geoCounts = () => ({ ...geoFulfilled });

/**
 * The line each browser script prints beside its own summary: one number per host, and the total.
 *
 * Zero is an answer, not a blank. It means no page in that script's contexts mounted the location
 * hook, or the route did not match the request it made - and either way the reader is looking at
 * the fact rather than inferring it from an absence.
 */
const geoSummary = () => {
  const parts = GEO_HOSTS.map((host) => `${host}=${geoFulfilled[host]}`);
  const total = GEO_HOSTS.reduce((sum, host) => sum + geoFulfilled[host], 0);
  return `geo lookups fulfilled: ${parts.join(" ")} (${total} total)`;
};

/**
 * Answers the two geo-IP hosts for one browser context, so a page that mounts the location hook
 * renders the same location on every run.
 *
 * The response carries `access-control-allow-origin` because the request is cross-origin from the
 * UI's own port: a fulfilled response without it is exactly the CORS refusal ipapi.co produced in
 * #2100, and a stub that reproduces the failure it was written to remove would look like a fix.
 */
const stubGeo = async (context) => {
  await context.route(isGeoUrl, (route) => {
    const requested = route.request().url();
    const host = hostOf(requested);
    // Counted before the fulfil, so a fulfil that throws still reads as matched: the question this
    // number answers is whether the route met the request, not whether the response was accepted.
    if (host !== null && Object.prototype.hasOwnProperty.call(geoFulfilled, host)) {
      geoFulfilled[host] += 1;
    }
    const body = geoBodyFor(requested);
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify(body ?? {}),
    });
  });
  return context;
};

module.exports = { GEO_BODIES, GEO_HOSTS, isGeoUrl, geoBodyFor, geoCounts, geoSummary, stubGeo };
