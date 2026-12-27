// The browser checks' geo-IP calls, answered by the harness instead of by two public APIs.
//
// Row: #2100's ui-flows run recorded `http 429 GET https://ipwho.is/` and a CORS refusal on
// ipapi.co/json as ten blocking entries on pages the cut never touched; #2114 had 38 of 77 steps
// erroring on the same 429 and then all 77 pass on a re-run of the same head; #2116 hit the same
// class an hour later. A required check that a third party's rate limiter can redden is not
// measuring this repository, and a re-run is not a fix.
//
// The stub is tests/ui/geo.js, installed beside every `newContext` in tests/ui. This spec holds the
// two things that make it a fix rather than a mask: the hosts are read out of the hook that calls
// them, so a third lookup added to the hook is a failure here until it is answered there, and the
// installer is required in every script that opens a browser, so a new harness cannot be born
// without it.
//
// The noise list in tests/ui/noise.js is deliberately not touched: an entry there would excuse the
// failure rather than remove it, and the row that owns that list is about an excuse that outlived
// its subject.
import fs from "fs";
import path from "path";
import {
  GEO_BODIES,
  GEO_HOSTS,
  geoBodyFor,
  geoCounts,
  geoSummary,
  isGeoUrl,
  stubGeo,
  type GeoRoute,
} from "../../tests/ui/geo";

// What `route.fulfill` is handed, named so the case can read what the stub would send without
// reaching into Playwright's types for a call it never makes.
type Fulfilled = {
  status: number;
  contentType: string;
  headers: Record<string, string>;
  body: string;
};

const ROOT = path.join(__dirname, "../..");
const HOOK = path.join(ROOT, "apps/user-ui/src/hooks/useLocationTracking.tsx");
const UI_DIR = path.join(ROOT, "tests/ui");

// The lookups the hook makes, read from the hook rather than listed here: a copy of the list would
// agree with itself while the app gained a third endpoint nobody answers.
const hookHosts = (): string[] => {
  const text = fs.readFileSync(HOOK, "utf8");
  const found = [...text.matchAll(/fetch\(\s*["'`](https?:\/\/[^"'`]+)["'`]/g)].map(
    (match) => new URL(match[1]).hostname,
  );
  return [...new Set(found)];
};

// Every browser context a harness script creates, and how many stubs it installs. Both counts are
// text counts on purpose: the property is that no context is opened without the stub beside it, and
// a reader that resolved the code would have to run the script to answer it.
const contextSites = (): { file: string; contexts: number; stubs: number }[] =>
  fs
    .readdirSync(UI_DIR)
    .filter((name) => name.endsWith(".mjs"))
    .sort()
    .map((name) => {
      const text = fs.readFileSync(path.join(UI_DIR, name), "utf8");
      return {
        file: name,
        contexts: (text.match(/\.newContext\(/g) ?? []).length,
        stubs: (text.match(/stubGeo\(/g) ?? []).length,
      };
    })
    .filter((site) => site.contexts > 0);

describe("the lookups the storefront makes", () => {
  it("are read from the hook, so this list cannot drift away from the app", () => {
    // Two today: ipwho.is first, ipapi.co as the fallback the hook falls through to when the first
    // answers without a country and a city.
    expect(hookHosts().sort()).toEqual(["ipapi.co", "ipwho.is"]);
  });

  it("are every one of them answered by the stub", () => {
    for (const host of hookHosts()) {
      expect(GEO_HOSTS).toContain(host);
      expect(isGeoUrl(`https://${host}/`)).toBe(true);
    }
  });
});

describe("what the stub answers with", () => {
  it("carries the fields the hook reads, so the success branch is the one taken", () => {
    // The hook's first branch: `data.success && data.country && data.city`. A fixture missing one
    // of them sends every page down the "Unknown / Location Not Available" path, which is a
    // different render than the one a buyer sees - a green check measuring the wrong page.
    const ipwho = geoBodyFor("https://ipwho.is/");
    expect(ipwho?.success).toBe(true);
    expect(ipwho?.country).toBe("Egypt");
    expect(ipwho?.city).toBe("Cairo");

    // The fallback's own shape, in case the first host is ever the one that fails: ipapi.co names
    // the country `country_name`.
    const ipapi = geoBodyFor("https://ipapi.co/json/");
    expect(ipapi?.country_name).toBe("Egypt");
    expect(ipapi?.city).toBe("Cairo");
  });

  it("answers each host with its own body, not one shared object", () => {
    // One body for both would pass the case above for whichever host it was written for and leave
    // the other rendering nothing, which is the failure a single fixture hides.
    expect(GEO_BODIES["ipwho.is"]).not.toBe(GEO_BODIES["ipapi.co"]);
    expect(Object.keys(GEO_BODIES).sort()).toEqual(["ipapi.co", "ipwho.is"]);
  });

  it("fulfils with a 200 that a cross-origin page may read", async () => {
    // The CORS half is the one that cost #2100 its run: ipapi.co answered with
    // `net::ERR_FAILED - blocked by CORS policy`, and a stub that fulfils without the header
    // reproduces the failure it was written to remove.
    const routes: {
      predicate: (url: string | URL) => boolean;
      handler: (route: GeoRoute) => unknown;
    }[] = [];
    await stubGeo({
      route: (predicate, handler) => {
        routes.push({ predicate, handler });
        return Promise.resolve();
      },
    });

    expect(routes).toHaveLength(1);
    const route: GeoRoute = {
      request: () => ({ url: () => "https://ipwho.is/" }),
      fulfill: (options) => options as unknown as Fulfilled,
    };
    const fulfilled = (await routes[0].handler(route)) as Fulfilled;

    expect(fulfilled.status).toBe(200);
    expect(fulfilled.contentType).toBe("application/json");
    expect(fulfilled.headers["access-control-allow-origin"]).toBe("*");
    expect(JSON.parse(fulfilled.body)).toMatchObject({ country: "Egypt", city: "Cairo" });
  });
});

// The failure a browser would catch and this box cannot: a stub that installs and never fires.
// ui.mjs records a response only when it is 400 or worse and a request only when it fails, so a
// geo lookup that answers 200 writes nothing anywhere - the CI lane measured zero occurrences of
// either host across the whole ui-flows log at b4653082, where the dependency is live. The count
// is therefore the only evidence that the route met the request, and it has to be taken in the
// handler rather than at install or it says nothing.
describe("the stub's own count", () => {
  const install = async () => {
    const routes: { handler: (route: GeoRoute) => unknown }[] = [];
    await stubGeo({
      route: (_predicate, handler) => {
        routes.push({ handler });
        return Promise.resolve();
      },
    });
    const fire = (url: string) =>
      routes[0].handler({
        request: () => ({ url: () => url }),
        fulfill: (options) => options as unknown as Fulfilled,
      });
    return { fire };
  };

  it("counts nothing when it only installs, which is the stub that never fires", async () => {
    const before = geoCounts();
    await install();

    expect(geoCounts()).toEqual(before);
  });

  it("counts the requests it actually answered, one host at a time", async () => {
    const before = geoCounts();
    const { fire } = await install();

    await fire("https://ipwho.is/");
    await fire("https://ipwho.is/");
    await fire("https://ipapi.co/json/");

    const after = geoCounts();
    expect(after["ipwho.is"]).toBe(before["ipwho.is"] + 2);
    expect(after["ipapi.co"]).toBe(before["ipapi.co"] + 1);
    // A host the stub does not know is not a request it answered, so it moves neither number.
    const unknown = { ...after };
    await fire("https://example.test/");
    expect(geoCounts()).toEqual(unknown);
  });

  it("prints a line a reader can act on, with both hosts and the total", () => {
    const counts = geoCounts();
    const total = GEO_HOSTS.reduce((sum, host) => sum + counts[host], 0);
    const line = geoSummary();

    for (const host of GEO_HOSTS) expect(line).toContain(`${host}=${counts[host]}`);
    expect(line).toContain(`(${total} total)`);
    expect(line.startsWith("geo lookups fulfilled: ")).toBe(true);
  });
});

describe("what the stub must not touch", () => {
  it.each([
    // The stack's own API calls, which the harness drives and the pages assert on.
    "http://localhost:8080/api/logged-in-user",
    "http://localhost:3000/products",
    // A lookalike host, which a substring or glob matcher would swallow.
    "https://ipwho.is.example.com/",
    "https://notipapi.co/json/",
    // A path that merely names the service.
    "http://localhost:3000/ipwho.is",
  ])("lets %s through", (url) => {
    expect(isGeoUrl(url)).toBe(false);
    expect(geoBodyFor(url)).toBeNull();
  });
});

describe("every script that opens a browser", () => {
  it("installs the stub for every context it creates", () => {
    const sites = contextSites();

    // Fail closed: a walk that found no script would report a clean tree with the same confidence
    // as a real one.
    expect(sites.length).toBeGreaterThan(0);
    expect(sites.map((site) => site.file)).toContain("ui.mjs");

    // Not "at least one stub": one per context, so a script that opens a second context - the
    // mobile one, the anonymous one - answers the geo lookup there too.
    const unguarded = sites
      .filter((site) => site.stubs < site.contexts)
      .map((site) => `${site.file}: ${site.contexts} context(s), ${site.stubs} stub(s)`);
    expect(unguarded).toEqual([]);
  });

  it("prints what the stub answered, beside its own summary", () => {
    // Installed and printed are two claims, and the second is the one a reader acts on: a zero in
    // the log is the fact, and a script that never prints the number leaves the failure invisible
    // in exactly the run that would reveal it.
    const silent = contextSites()
      .filter((site) => !fs.readFileSync(path.join(UI_DIR, site.file), "utf8").includes("geoSummary("))
      .map((site) => site.file);
    expect(silent).toEqual([]);
  });
});
