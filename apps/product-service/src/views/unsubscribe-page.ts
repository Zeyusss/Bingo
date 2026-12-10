import type { Response } from "express";

// The pages the unsubscribe link answers with. They live here rather than in the
// controller so the handlers stay short enough to read at a glance - what a
// reader of the controller needs to see is that the GET asks and the POST
// writes, not a block of markup in between.

const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      (
        { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as Record<
          string,
          string
        >
      )[c],
  );

const BUTTON = [
  "display:inline-block;width:100%;padding:.8rem 1rem;font:inherit;font-weight:600;",
  "color:#fff;background:#1b1b1b;border:0;border-radius:10px;cursor:pointer",
].join("");
const PAGE_HEAD =
  "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
  "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
  "<meta name=\"robots\" content=\"noindex\">";
const BODY_OPEN =
  "<body style=\"margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;" +
  "background:#f5f5f2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;" +
  "color:#1b1b1b\"><main style=\"max-width:32rem;width:calc(100% - 2rem);padding:2rem;background:#fff;" +
  "border:1px solid #e4e4df;border-radius:14px;text-align:center\">";
const BODY_CLOSE = "</main></body></html>";
const H1 =
  "<h1 style=\"font-size:1.3rem;line-height:1.35;margin:0 0 .75rem;font-weight:600\">";
const PARA = "<p style=\"margin:0;color:#4a4a4a;line-height:1.6\">";

// A real page rather than a bare form: someone arriving here has just been told
// they are unsubscribed, so the page says what has and has not happened yet.
export const sendUnsubscribePage = (
  res: Response,
  title: string,
  body: string,
  status = 200,
): Response =>
  res
    .status(status)
    .type("html")
    // The link's token is in this page's URL. Nothing here links out and nothing
    // loads from another origin, so same-origin keeps the token out of a cache, a
    // search index and any Referer a browser would send. It has to be same-origin
    // rather than no-referrer: a document served with no-referrer submits its form
    // with `Origin: null`, and the origin guard refuses that, so the confirm button
    // never worked for the person it was built for.
    .set("Cache-Control", "no-store")
    .set("X-Robots-Tag", "noindex")
    .set("Referrer-Policy", "same-origin")
    .send(
      PAGE_HEAD +
        "<title>" +
        escapeHtml(title) +
        "</title></head>" +
        BODY_OPEN +
        H1 +
        escapeHtml(title) +
        "</h1>" +
        body +
        BODY_CLOSE,
    );

// Row 1691, third reading: this page ended "or turn them off from your account", the
// same promise the success page made and the product does not keep. There is no opt-in
// anywhere in the tree - optOutOfCartEmails only ever sets the flag true, the router
// publishes no route that clears it, no screen in any app calls one, and deleting the
// cart record is not a way back either (removeAbandonedCartRecord keeps a row that
// carries an opt-out and only resets its counters). The route that does work is the one
// this page already names: a fresh link in the newest reminder email. That half stays.
//
// The first half was worse than the promise: "you are still getting cart reminder emails"
// asserted a state this page never read, and the person most likely to see it is exactly
// the one it was wrong about - someone who opted out and then clicked an older link. The
// sentence now comes from the answer, and there is a third sentence for the case where
// the answer did not arrive, because a page that cannot tell must not guess in either
// direction.
export type InvalidLinkState = "opted-out" | "still-subscribed" | "unknown";

const INVALID_LINK_BODY: Record<InvalidLinkState, string> = {
  "still-subscribed":
    "Nothing has changed, and you are still getting cart reminder emails. If you want to stop them, open the newest reminder email and use the link in it.",
  "opted-out":
    "Cart reminder emails are already turned off for your account, so nothing has changed. Order confirmations and delivery updates are unaffected.",
  // The read failed. Nothing about whether emails are arriving can be said, so nothing is:
  // the route that works is still named, and "nothing has changed" is true of every state
  // because this path writes nothing.
  unknown:
    "Nothing has changed. If you want to stop cart reminder emails, open the newest reminder email and use the link in it.",
};

export const sendInvalidLinkPage = (
  res: Response,
  state: InvalidLinkState = "unknown",
): Response =>
  sendUnsubscribePage(
    res,
    "This unsubscribe link is invalid or has expired",
    PARA + INVALID_LINK_BODY[state] + "</p>",
  );

export const sendUnsubscribedPage = (res: Response): Response =>
  sendUnsubscribePage(
    res,
    "You are unsubscribed from cart reminder emails",
    // Row 1691, third reading: this used to end "and you can turn the reminders back on
    // from your account at any time", and no such control exists. The only writer of
    // emailOptOut is optOutOfCartEmails, which sets it true, and nothing in any app calls
    // it with false or renders a switch for it. A page that names a door the product does
    // not have sends the person looking for a setting that was never built.
    PARA +
      "We will not send you reminders about items left in your cart. Order confirmations and delivery updates are unaffected.</p>",
  );

// Row 1691, second half: the person who is already out.
//
// The GET used to ask everyone, including someone whose reminders had already stopped -
// the page read no state at all. Asking them to confirm stopping something that has
// stopped is the same lie in the other direction: it reads as an action still pending,
// and the only thing it offers is a button that would write again. This page says the
// true thing and offers nothing to press: no form, no button, no link back into the
// write path, and no promise of a way back that the product does not have.
export const sendAlreadyUnsubscribedPage = (res: Response): Response =>
  sendUnsubscribePage(
    res,
    "You are already unsubscribed",
    PARA +
      "Cart reminder emails are already turned off for your account, so there is nothing to confirm and following this link again will not change anything. Order confirmations and delivery updates are unaffected.</p>",
  );

// Row 1691, fourth reading: this page said "so you are still getting cart reminder
// emails" to everyone, and the POST never read the state either - the write it was
// reporting on had just failed, so it knew nothing at all. Someone who opted out months
// ago and clicked an old link was told, on the page that exists to apologise, that the
// thing they had done had not worked. It answers for the state now, with the same three
// answers as the invalid page and one more thing to say when the answer is opted-out:
// there is nothing to try again.
const FAILED_BODY: Record<InvalidLinkState, string> = {
  "still-subscribed":
    "We could not save your choice, so you are still getting cart reminder emails. Please try the link again in a moment.",
  "opted-out":
    "Cart reminder emails are already turned off for your account, so there is nothing to save. Order confirmations and delivery updates are unaffected.",
  unknown:
    "We could not save your choice, and we could not check your email settings just now. Please try the link again in a moment.",
};

export const sendUnsubscribeFailedPage = (
  res: Response,
  state: InvalidLinkState = "unknown",
): Response =>
  sendUnsubscribePage(
    res,
    "Something went wrong",
    PARA + FAILED_BODY[state] + "</p>",
    500,
  );

// The form posts back to the URL it was served from (an empty action), so the
// page does not have to know which prefix the gateway mounted the service under.
export const confirmForm = (userId: string, token: string): string =>
  "<p style=\"margin:0 0 1.25rem;color:#4a4a4a;line-height:1.6\">You followed a link to stop the emails " +
  "reminding you about items left in your cart. Nothing has changed yet. Confirm below and we will stop " +
  "sending them.</p><form method=\"post\" action=\"\" style=\"margin:0\">" +
  "<input type=\"hidden\" name=\"userId\" value=\"" +
  escapeHtml(userId) +
  "\"><input type=\"hidden\" name=\"token\" value=\"" +
  escapeHtml(token) +
  "\"><button type=\"submit\" style=\"" +
  BUTTON +
  "\">Yes, stop the reminders</button></form>" +
  "<p style=\"margin:1rem 0 0;color:#6b6b6b;font-size:.85rem;line-height:1.5\">Close this page and nothing " +
  "changes: you keep getting the reminders.</p>";
