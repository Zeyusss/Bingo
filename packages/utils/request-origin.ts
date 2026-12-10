// Whether an Origin header names the same origin as the request it arrived on.
//
// The question a CSRF guard is really asking is "did this come from a page we
// served, or from somewhere else", and a page the API itself rendered answers
// yes: the browser sends that page's own origin, which is this request's own
// host. Judging that against CORS_ORIGINS - a list of the *other* sites we accept
// - refuses a form the API served to the person who was asked to submit it. The
// unsubscribe confirm page is exactly that shape: it is built from the public API
// URL, so its POST carries the API's own origin, and the gateway answered 403 to
// the click the email had invited.
//
// Host and port are compared; the scheme is not, and that is about the deployment
// rather than convenience. Behind TLS termination the socket is http while the
// browser's Origin says https, so a scheme comparison would refuse every
// same-origin form in exactly the deployment this exists to fix. Host and port
// still have to match exactly, so a sibling name (shop.example.com against
// api.example.com) and another port on the same name are both foreign.
//
// The Host header is the anchor because a browser sets it from the URL it fetched
// and a cross-site page cannot choose it: a forgery from evil.example posting to
// us still sends our Host, and its Origin is what gives it away.
//
// "null" - the Origin a sandboxed frame or a redirected context sends - does not
// parse as a URL, and is never same-origin.
const HTTP_SCHEMES = new Set(["http:", "https:"]);

export const isSameOriginRequest = (
  origin: string,
  req: { headers: Record<string, string | string[] | undefined> },
): boolean => {
  const rawHost = req.headers.host;
  const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost ?? "").trim();
  if (!host) return false;

  let parsed: URL;
  try {
    parsed = new URL(origin.trim());
  } catch {
    return false;
  }
  if (!HTTP_SCHEMES.has(parsed.protocol)) return false;
  return parsed.host.toLowerCase() === host.toLowerCase();
};

export default isSameOriginRequest;
