import type { Request } from "express";
import { UPSTREAM_TIMEOUT_CODE, UPSTREAM_UNREACHABLE_CODE } from "@packages/utils/http/retry-policy";

// One shape for both proxy failures, so a page can tell them apart without
// parsing prose. A timeout is 504 and its message says the work may still be
// completing: a timed-out POST is never retried by the client, it is confirmed
// by reading the order back.
//
// The elapsed check below needs to know when the proxy attempt started, and it
// reads that from a stamp the mount's own decorator puts on the request. A mount
// that forgets to stamp used to look like a request that started in 1970, so
// every reset on it cleared the "did the leash run out" test and reported a
// timeout. Both the stamp and the handler live here so a mount cannot take one
// without the other, and a missing stamp is treated as "no evidence of a
// timeout" rather than as an ancient start time.

const PROXY_STARTED_AT = "__proxyStartedAt";

/** Mark when this proxy attempt began. Call from a mount's proxyReqOptDecorator. */
export const stampProxyStart = (srcReq: Request): void => {
  (srcReq as any)[PROXY_STARTED_AT] = Date.now();
};

export const proxyStartedAt = (req: any): number => {
  const started = Number(req?.[PROXY_STARTED_AT] ?? 0);
  return Number.isFinite(started) && started > 0 ? started : 0;
};

export const makeProxyErrorHandler =
  (mount: string, timeoutMs: number) => (err: any, res: any) => {
    // The library enforces `timeout` by aborting the request, so a timeout
    // arrives here as ECONNRESET with "socket hang up", not as ETIMEDOUT.
    // Elapsed time is what tells the two apart: an upstream that reset us early
    // did it before the leash ran out. The margin is deliberate rather than an
    // equality, because the abort and the timer that caused it do not land in
    // the same tick.
    const startedAt = proxyStartedAt(res?.req);
    const elapsed = startedAt ? Date.now() - startedAt : 0;
    const aborted =
      err?.code === "ECONNRESET" ||
      err?.code === "ABORT_ERR" ||
      err?.code === "ECONNABORTED";
    const timedOut =
      err?.code === "ETIMEDOUT" ||
      err?.code === "ESOCKETTIMEDOUT" ||
      (aborted && startedAt > 0 && elapsed >= timeoutMs - 500) ||
      /timeout|timed ?out/i.test(String(err?.message ?? err ?? ""));
    const status = timedOut ? 504 : 502;
    const requestId = (res?.req?.headers?.["x-request-id"] as string) || "none";
    const method = String(res?.req?.method || "").toUpperCase();
    // A timed-out POST may have done its work and lost only the answer, so it is
    // told to confirm rather than to try again. A GET submitted nothing, so there
    // is nothing to confirm and the wording stays plain.
    // Only a read is safe to repeat. Every other method can have changed
    // something before the answer was lost, so it is told to confirm rather than
    // to try again: a cancel is a PUT, and a refund may already be under way.
    const isRead = method === "GET" || method === "HEAD";
    const message = timedOut
      ? isRead
        ? "The server took too long to answer. Try again in a moment."
        : "The server took too long to answer. This request may still be completing, so check before trying again."
      : isRead
        ? // A read submitted nothing, so there is no change to promise and no write to confirm.
          // "This request changed nothing" was printed for both methods, and it is a claim the
          // gateway cannot support on a write: an upstream that never answered may have received
          // the request and carried it out, which is exactly what the timeout arm above refuses to
          // claim. The same uncertainty gets the same treatment here.
          //
          // It names the request and stops there. This sentence used to add "so this page could not
          // be loaded", and the gateway cannot know that: it sees one request fail, not the page
          // that made it. A buyer's search page with nine products on screen lost a background
          // notifications poll and was told the page could not be loaded, three times over three
          // retries; a seller's dashboard lost the same poll above a balance card that had already
          // printed the figure. Whether a page loaded is a fact the surface has and the gateway
          // does not, so the surface says it in its own words and this line stays about the read.
          "The server could not be reached. Try again in a moment."
        : "The server could not be reached. We cannot tell whether this request went through, so check before trying again.";
    console.error(
      `[api-gateway] ${timedOut ? "timeout" : "upstream unreachable"} on ${mount} (request ${requestId}, ${method || "unknown"}): ${err?.code || err?.message || err} after ${elapsed}ms of a ${timeoutMs}ms leash${startedAt ? "" : " (no start stamp on this mount)"}`,
    );
    res.status(status).json({
      status: "error",
      code: timedOut ? UPSTREAM_TIMEOUT_CODE : UPSTREAM_UNREACHABLE_CODE,
      message,
    });
  };
