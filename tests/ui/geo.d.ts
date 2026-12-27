// The shapes `geo.js` exports, written from the module: the two hosts the storefront's location
// hook calls, the body each one is answered with, the matcher that decides what counts as one of
// them, and the installer every browser context calls beside its `newContext`.
//
// `GeoRoute` is the part of Playwright's route the stub uses and nothing more, so a case can drive
// the handler with a stand-in and assert what it fulfils without a browser.
export const GEO_HOSTS: string[];
export const GEO_BODIES: Record<string, Record<string, unknown>>;

export function isGeoUrl(url: string | URL): boolean;
export function geoBodyFor(url: string | URL): Record<string, unknown> | null;

/** What the stub has actually answered, per host, for this run. Counted in the fulfil handler. */
export function geoCounts(): Record<string, number>;
/** The line each browser script prints beside its own summary: one number per host, and the total. */
export function geoSummary(): string;

export interface GeoRoute {
  request: () => { url: () => string };
  fulfill: (options: {
    status: number;
    contentType: string;
    headers: Record<string, string>;
    body: string;
  }) => unknown;
}

export interface GeoContext {
  route: (
    predicate: (url: string | URL) => boolean,
    handler: (route: GeoRoute) => unknown,
  ) => Promise<unknown>;
}

export function stubGeo(context: GeoContext): Promise<unknown>;
