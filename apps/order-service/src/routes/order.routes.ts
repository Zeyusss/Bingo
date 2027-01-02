import { requireCsrf } from "@packages/middleware/csrf";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import { allowClosedAccountOrderReads } from "@packages/middleware/closed-account-order-reads";
import isAuthenticatedFresh from "@packages/middleware/isAuthenticatedFresh";
import express, { Router } from "express";
import {
  createPaymentIntent,
  createPaymentSession,
  verifyingPaymentSession,
  getSellerOrders,
  getSellerPayments,
  getSellerWallet,
  createPayoutDestination,
  listPayoutDestinations,
  archivePayoutDestination,
  requestWithdrawal,
  listShopWithdrawals,
  adminWithdrawalQueue,
  adminShopsWithoutALiveDestination,
  adminDecideWithdrawal,
  adminVerifyWithdrawalDestination,
  sellerCancelWithdrawal,
  recordCashRemittance,
  recordReceiptForBuyer,
  getOrderDetails,
  updateDeliveryStatus,
  reverseDeliveryStep,
  confirmDeliveryReceived,
  disputeDelivery,
  verifyCouponCode,
  getUserOrders,
  getRecentOrders,
  getAdminOrders,
  getRefundsNeedingAttention,
  getReconciliationQueue,
  declareHandPayoutUnrecorded,
  settleManualOrderRefund,
  getSellerAbandonmentAnalytics,
  getAdminAbandonmentAnalytics,
  cancelOrder,
  closeUncollectedCodOrder,
  confirmCashOnDelivery,
  getOrderWhatsAppLink,
  resolveDeliveryDispute,
  resendOrderConfirmation,
  adminCancelOrder,
  addBuyerCaseNote,
  createHelpRequest,
  getHelpRequest,
  listSellerHelpRequests,
  answerHelpRequest,
  openCase,
  uploadCasePhotoHandler,
  listCases,
  listUnreadableCases,
  recordCaseRepair,
  getCase,
  requestSellerAnswer,
  decide,
  reopenCase,
  refuseCaseReopenRequest,
  requestCaseReopen,
  reassignCase,
  settleRefund,
  declarePayoutNotRecorded,
  clearUnattributedRefund,
  clearRefundOwed,
  clearReconciliation,
  closeLostChargeback,
  reduceRefundToBankFigure,
  getReconciliationWorkItems,
  takeReconciliationWorkItem,
  decideReconciliationWorkItem,
} from "../controllers/order";
import { hasUserAccount, isAdmin, isSeller } from "@packages/middleware/authorizeRoles";
import { requireRecentAdminMfa } from "@packages/middleware/requireRecentAdminMfa";
import {
  requireRecentReauth,
  requireRecentReauthSaying,
} from "@packages/middleware/requireRecentReauth";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";
import {
  ADMIN_CASE_ADDRESS_KEY,
  ADMIN_CASE_ADDRESS_LIMIT,
  ADMIN_CASE_ADDRESS_MESSAGE,
  ADMIN_CASE_LIMIT,
  CASE_ADMIN_READ_LIMIT,
  CASE_BUYER_LIMIT,
  CASE_BUYER_READ_LIMIT,
  CASE_SELLER_LIMIT,
  couponRateLimiter,
} from '../middleware/rateLimiter';

// The admin refund queue's limiter, built here rather than beside the others.
// Static analysis only recognises a limiter constructed in the file that
// registers the route: the same instance imported from the middleware folder
// read as no limiter at all, and both routes were flagged as "authorization but
// not rate-limited" while carrying one.
//
// It counts on the same Redis key as the case routes' limiter below - the same
// window, the same 20 per minute, the same per-account key, the same prefix - so
// an admin working cases and an admin paging the refund queue spend one allowance
// rather than two.
// The window, the limit, the Redis prefix and the key shape all come from
// ADMIN_CASE_LIMIT, the same constants the case routes' limiter is built from, so
// the two spend one allowance by construction rather than by two copies of the
// same strings. Exported so a test can drive both limiters and compare the Redis
// key each one counts on.
export const refundQueueAdminRateLimiter = rateLimit({
  windowMs: ADMIN_CASE_LIMIT.windowMs,
  max: ADMIN_CASE_LIMIT.max,
  store: new RedisRateLimitStore(ADMIN_CASE_LIMIT.prefix),
  standardHeaders: true,
  legacyHeaders: false,
  // After isAuthenticated, so the account is what is counted, not the address.
  keyGenerator: ADMIN_CASE_LIMIT.key,
  // The queue's own words: these two routes are not the case routes, even though
  // they share the bucket.
  message: {
    success: false,
    message: "Too many refund queue requests. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});

// The admin's eight case routes, including the three that move money: a decision
// and a cash settlement each reach a payment provider, a reassign and a
// clear-unattributed write the case's money fields, and a clear-refund-owed
// withdraws one of them. An authenticated loop must not be able to hammer any of
// them. Per admin account, because that is who is looping.
//
// Built here rather than beside the buyer and seller case limiters for the reason
// above: an instance imported from the middleware folder read as no limiter at
// all, and the reassign route added in this PR was flagged "authorization but is
// not rate-limited" while carrying this one. One instance for all seven, so a
// second bucket never appears; the constants make it the refund queue's bucket
// too, and the message stays the case routes' own.
export const caseAdminRateLimiter = rateLimit({
  windowMs: ADMIN_CASE_LIMIT.windowMs,
  max: ADMIN_CASE_LIMIT.max,
  store: new RedisRateLimitStore(ADMIN_CASE_LIMIT.prefix),
  standardHeaders: true,
  legacyHeaders: false,
  // After isAuthenticated, so the account is what is counted, not the address.
  keyGenerator: ADMIN_CASE_LIMIT.key,
  message: {
    status: "error",
    message: ADMIN_CASE_LIMIT.message,
    code: "rate_limited",
  },
});

// The buyer's case routes - asking for help, opening a case, reading one - and
// the seller's side of a help request: the list they answer from and the answer
// itself.
//
// Both are built here rather than beside the other limiters in the middleware
// folder for the reason the two admin limiters above are: static analysis only
// recognises a limiter constructed in the file that registers the route, and an
// instance imported from the middleware folder read as no limiter at all, which
// is how these routes were flagged as "authorization but is not rate-limited"
// while carrying one. The window, the limit, the Redis prefix and the words are
// the ones they were built from before, so the bucket a buyer is already
// spending is the bucket that counts.
// The buyer's case reads get their own bucket: see CASE_BUYER_READ_LIMIT. Same construction, a
// different prefix and ceiling, so a reload never spends a write's allowance.
export const caseBuyerReadRateLimiter = rateLimit({
  windowMs: CASE_BUYER_READ_LIMIT.windowMs,
  max: CASE_BUYER_READ_LIMIT.max,
  store: new RedisRateLimitStore(CASE_BUYER_READ_LIMIT.prefix),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    `user-${(req as any).user?.id ?? ipKeyGenerator(String((req as any).ip ?? ''), 56)}`,
  message: {
    status: "error",
    message: CASE_BUYER_READ_LIMIT.message,
    code: "rate_limited",
  },
});

export const caseBuyerRateLimiter = rateLimit({
  windowMs: CASE_BUYER_LIMIT.windowMs,
  max: CASE_BUYER_LIMIT.max,
  store: new RedisRateLimitStore(CASE_BUYER_LIMIT.prefix),
  standardHeaders: true,
  legacyHeaders: false,
  // After isAuthenticated, so the account is what is counted, not the address.
  // The address fallback goes through express-rate-limit's own ipKeyGenerator,
  // as ADMIN_CASE_LIMIT.key does, so an IPv6 client counts once rather than once
  // per address in its /56.
  keyGenerator: (req: any) =>
    `user-${(req as any).user?.id ?? ipKeyGenerator(String((req as any).ip ?? ''), 56)}`,
  message: {
    status: "error",
    message: CASE_BUYER_LIMIT.message,
    code: "rate_limited",
  },
});

// The seller's bucket keys on the seller account, not the address:
// isAuthenticated puts a seller token on req.seller and never on req.user, so a
// buyer-shaped key would have fallen back to the client address and given every
// seller behind one address the same bucket. The address is only the last
// resort, through ipKeyGenerator for the reason above.
export const caseSellerRateLimiter = rateLimit({
  windowMs: CASE_SELLER_LIMIT.windowMs,
  max: CASE_SELLER_LIMIT.max,
  store: new RedisRateLimitStore(CASE_SELLER_LIMIT.prefix),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    `seller-${(req as any).seller?.id ?? ipKeyGenerator(String((req as any).ip ?? ''), 56)}`,
  message: {
    status: "error",
    message: CASE_SELLER_LIMIT.message,
    code: "rate_limited",
  },
});

// The four routes that start and verify a checkout: they read and write the
// session, one of them reaches Stripe and writes the session back, and none of
// them carried a limiter. One bucket per account for the four, because a single
// checkout is a sequence of them - start, verify, mint, and a retry of any of
// those - and twenty a minute leaves room for that sequence and a retry without
// leaving room for a loop. Built in this file
// for the same reason as the refund queue's limiter above: static analysis only
// recognises a limiter constructed in the file that registers the route, and an
// imported one read as no limiter at all. CodeQL flagged this route as "a
// database access, but is not rate-limited" (order.routes.ts:106), which was
// true: it had none.
// The production limit, and the number the spec pins. An environment overrides
// it with RATE_LIMIT_ORDER_PAYMENT_MAX, the same way every other service's limit
// is lifted for the browser flows rather than the flows masking their 429s - and
// the flows do need it: they run `next dev`, where StrictMode runs each mount
// effect twice, so a checkout costs six calls there and three customer flows in
// one minute come to twenty-three against this cap.
export const PAYMENT_ROUTES_LIMIT_MAX = (() => {
  const v = parseInt(process.env.RATE_LIMIT_ORDER_PAYMENT_MAX || "", 10);
  return Number.isFinite(v) && v > 0 ? v : 20;
})();

export const paymentRoutesRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: PAYMENT_ROUTES_LIMIT_MAX,
  store: new RedisRateLimitStore('order-payment'),
  standardHeaders: true,
  legacyHeaders: false,
  // After isAuthenticatedFresh, so the account is what is counted, not the
  // address: two buyers behind one carrier NAT must not share a bucket. The
  // address fallback goes through express-rate-limit's own ipKeyGenerator, the
  // same as ADMIN_CASE_LIMIT.key, so an IPv6 client counts once rather than once
  // per address in its /56 - and so the library's own check on a hand-rolled
  // fallback stops reporting this limiter as misconfigured.
  keyGenerator: (req: any) =>
    `user-${(req as any).user?.id ?? ipKeyGenerator(String((req as any).ip ?? ''), 56)}`,
  message: {
    success: false,
    message: "Too many payment attempts. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});

const router: Router = express.Router();

// Row 485: the repo's double-submit check, scoped to the role each route
// already guards (packages/middleware/csrf.ts, the same wrappers admin-service,
// blog-service and seller-service build). The names are the ones
// scripts/check-route-guards.js reads, so a write added without one fails there
// instead of shipping the gap.
const userCsrf = requireCsrf(["user"]);
const sellerCsrf = requireCsrf(["seller"]);
const adminCsrf = requireCsrf(["admin"]);

// Help requests and cases. A buyer asks, waits out the seller's window, then
// opens a case; only an admin decides one.
// The limiter sits after isAuthenticated because it keys on the account, not the
// address: two buyers behind one carrier NAT must not share a bucket, and a
// signed-in account must not get a fresh one by changing network.
router.post("/help-request", isAuthenticated, hasUserAccount, userCsrf, caseBuyerRateLimiter, createHelpRequest);
router.get("/help-request/:orderId", isAuthenticated, hasUserAccount, caseBuyerReadRateLimiter, getHelpRequest);
// The photo goes up before the case exists, because a case cannot be created with a
// photo it does not have yet. Same guards as the open it belongs to.
router.post(
  "/cases/photos",
  isAuthenticated,
  hasUserAccount,
  userCsrf,
  caseBuyerRateLimiter,
  uploadCasePhotoHandler,
);
router.post("/cases", isAuthenticated, hasUserAccount, userCsrf, caseBuyerRateLimiter, openCase);
// The admin's read of one case, and the buyer's, on one route.
//
// The order page asks for this on every view, so an admin triaging the queue spends one
// read per order page. Spending the buyer's thirty an hour for that starved the screen the
// queue exists to feed: the thirty-first order page in an hour came back 429, the panel's
// catch could not tell it from a 404, and the page drew no case at all - the defect this
// cut fixes, reachable by two pages of triage.
//
// So the caller picks the bucket: an admin spends the admin read allowance, everyone else
// spends the buyer's, which is unchanged. Keyed per account on both, so one admin cannot
// be starved by another admin's traffic.
const isAdminCaller = (req: any) =>
  (req as any).role === "admin" ||
  Boolean((req as any).admin) ||
  (req as any).user?.role === "admin";

export const caseAdminReadRateLimiter = rateLimit({
  windowMs: CASE_ADMIN_READ_LIMIT.windowMs,
  max: CASE_ADMIN_READ_LIMIT.max,
  store: new RedisRateLimitStore(CASE_ADMIN_READ_LIMIT.prefix),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: CASE_ADMIN_READ_LIMIT.key,
  message: {
    status: "error",
    message: CASE_ADMIN_READ_LIMIT.message,
    code: "rate_limited",
  },
});

// Named so the route's own guard check can see a limiter on the registration; the choice
// of bucket is made here rather than by a second route, because two registrations of the
// same path would be two places to keep in step.
export const caseReadRateLimiter = (req: any, res: any, next: any) =>
  (isAdminCaller(req) ? caseAdminReadRateLimiter : caseBuyerReadRateLimiter)(req, res, next);

// The unreadable cases the sweep reported, above `/cases/:orderId`: registered after it, the word
// would be read as an order id and the route never reached.
router.get("/cases/unreadable", isAuthenticated, isAdmin, caseAdminRateLimiter, listUnreadableCases);
// The buyer's one write on a case that already exists: a note appended to its log, with no
// status change and no money field. It refuses on a closed case, because a note nobody reads
// is worse than a refusal that says where the buyer stands.
router.post("/cases/:orderId/note", isAuthenticated, hasUserAccount, userCsrf, caseBuyerRateLimiter, addBuyerCaseNote);
// The buyer's one request to look at a decided case again. Buyer-only, and rate limited with the
// rest of the case doors: the rule that answers whether the door is open is the handler's.
router.post("/cases/:orderId/reopen-request", isAuthenticated, hasUserAccount, userCsrf, caseBuyerRateLimiter, requestCaseReopen);
router.get("/cases/:orderId", isAuthenticated, caseReadRateLimiter, getCase);
router.get("/cases", isAuthenticated, isAdmin, caseAdminRateLimiter, listCases);
// The only exit from that list: a repair the module verifies before it records. There is no
// dismiss route, deliberately.
router.post("/cases/:id/repair", isAuthenticatedFresh, isAdmin, adminCsrf, caseAdminRateLimiter, recordCaseRepair);

// The seller's side of a help request (row 484): the open ones addressed to their
// shop, and the answer that lands in the buyer's chat.
router.get("/seller/help-requests", isAuthenticated, isSeller, caseSellerRateLimiter, listSellerHelpRequests);
// Two buckets, the way the close-cash door carries them. The one in front of the guards counts
// the address, which is the only thing there is to count before anyone is authenticated, and it
// is generous enough that a seller answering their own help requests never meets it. The one
// behind the role guard counts the account, and the CSRF check sits between the two: a forged
// request that can never carry a valid token is refused before it can spend a slot of the
// seller's own allowance.
router.post(
  "/seller/help-requests/:id/answer",
  rateLimit({
    windowMs: ADMIN_CASE_ADDRESS_LIMIT.windowMs,
    max: ADMIN_CASE_ADDRESS_LIMIT.max,
    store: new RedisRateLimitStore("order-seller-help-answer-net"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ADMIN_CASE_ADDRESS_KEY,
    message: { success: false, message: "Too many requests. Please wait a minute and try again.", retryAfter: 60 },
  }),
  isAuthenticatedFresh,
  isSeller,
  sellerCsrf,
  caseSellerRateLimiter,
  answerHelpRequest
);
// Every case action is an admin write, and an admin write takes a fresh session:
// a token issued before a password change must not keep deciding cases or
// settling payouts. These carried isAuthenticated alone.
router.post("/cases/:id/admin-request", isAuthenticatedFresh, isAdmin, adminCsrf, caseAdminRateLimiter, requestSellerAnswer);
// A decision and a settlement both reach a payment provider, so they carry the
// strictest bucket of the set.
// The six routes below move someone's money, so the session's second factor is not enough
// on its own: the operator re-enters a code within fifteen minutes
// (packages/middleware/requireRecentAdminMfa.ts). Reassigning a case, asking a seller a
// question and repairing a row do not move money and are left to the session alone.
router.post("/cases/:id/decision", isAuthenticatedFresh, isAdmin, adminCsrf, caseAdminRateLimiter, requireRecentAdminMfa, decide);
router.post("/cases/:id/reopen", isAuthenticatedFresh, isAdmin, adminCsrf, caseAdminRateLimiter, requireRecentAdminMfa, reopenCase);
// The other answer to the buyer's request. Not behind MFA and not a money door: it writes the admin's
// reason and the buyer reads it, and it can only answer a request that is still waiting.
router.post("/cases/:id/reopen-request/refuse", isAuthenticatedFresh, isAdmin, adminCsrf, caseAdminRateLimiter, refuseCaseReopenRequest);
// Handing a case to another admin. Ownership is accountability: it changes who
// follows the case and nothing about its money.
router.post("/cases/:id/reassign", isAuthenticatedFresh, isAdmin, adminCsrf, caseAdminRateLimiter, reassignCase);
// A cash payout is confirmed by a person, and that is what writes its ledger row.
router.post("/cases/:id/settle-refund", isAuthenticatedFresh, isAdmin, adminCsrf, caseAdminRateLimiter, requireRecentAdminMfa, settleRefund);
// The other answer to the same question: a person looked and the money never went out. It
// moves no money, but it clears the mark a reopen waits on (reopenRefusalOf,
// CASE_PAYOUT_UNRECORDED), so it carries the step-up the barrier beside it carries.
router.post("/cases/:id/payout-not-recorded", isAuthenticatedFresh, isAdmin, adminCsrf, caseAdminRateLimiter, requireRecentAdminMfa, declarePayoutNotRecorded);
// An unattributed refund blocks every case on the payment until a person says
// where the money went, so the action that unblocks them is the admin's too.
router.post("/cases/:id/clear-unattributed", isAuthenticatedFresh, isAdmin, adminCsrf, caseAdminRateLimiter, requireRecentAdminMfa, clearUnattributedRefund);
// The same figure, withdrawn. It is its own route rather than a null through the
// route above, because "no figure recorded" and "a figure of zero" are different
// statements about the money and the record path's amount field can only say the
// second. It refuses while the figure is load-bearing, which is why it can be an
// admin's route with no payout behind it.
router.post("/cases/:id/clear-refund-owed", isAuthenticatedFresh, isAdmin, adminCsrf, caseAdminRateLimiter, requireRecentAdminMfa, clearRefundOwed);

router.post("/create-payment-intent", isAuthenticatedFresh, hasUserAccount, userCsrf, paymentRoutesRateLimiter, createPaymentIntent);
router.post("/create-payment-session", isAuthenticatedFresh, hasUserAccount, userCsrf, paymentRoutesRateLimiter, createPaymentSession);
// A POST because it writes: the handler slides the checkout window and deletes
// the session when the window is over. As a GET it was outside the gateway's
// origin backstop, which passes every GET whatever the Origin; as a POST it is
// behind it like every other write. The checkout page sends the same request with
// the verb changed.
router.post("/verify-payment-session", isAuthenticated, hasUserAccount, userCsrf, paymentRoutesRateLimiter, verifyingPaymentSession);
router.post("/confirm-cod-order", isAuthenticatedFresh, hasUserAccount, userCsrf, paymentRoutesRateLimiter, confirmCashOnDelivery);

router.get("/get-seller-orders", isAuthenticated, isSeller, getSellerOrders);
// The payments page's own read: the same rows as the list above, with the totals
// the page reports computed on the server instead of from the rows on screen
// (row 16).
// The payments read totals every paid order in the shop to answer "what have I
// earned", so it reads more than a page and it gets a bucket of its own:
// sixty a minute, far past a person working the page and still a bound on a
// loop. The limiter is written here as a literal call, not built above and
// registered by name, for the reason the resend route below records: static
// analysis counts a limiter it can see constructed where the route is
// registered, and a name it cannot resolve reads as no limiter at all. Built
// above as a const, this route raised a CodeQL "authorization but not
// rate-limited" alert even though the limiter was right there in the chain.
router.get(
  "/get-seller-payments",
  isAuthenticated,
  isSeller,
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: new RedisRateLimitStore("order-seller-payments"),
    standardHeaders: true,
    legacyHeaders: false,
    // The seller is the account here. A seller token lands on req.seller, and
    // isAuthenticated never puts it on req.user: keyed on req.user this fell
    // through to the client address for every seller, giving one bucket to
    // every seller behind the same office or carrier NAT and a fresh allowance
    // to any seller who changed network. The address stays only as the fallback
    // for a request the guards let through with no seller on it.
    keyGenerator: (req: any) =>
      req.seller?.id
        ? `seller-${req.seller.id}`
        : `ip-${ipKeyGenerator(String(req.ip ?? ""), 56)}`,
    message: {
      success: false,
      message: "Too many payments refreshes. Please wait a minute and try again.",
      retryAfter: 60,
    },
  }),
  getSellerPayments
);

// The seller's wallet: what the platform is holding for the shop, and the rows it
// is holding it from. Read-only, and it reads every row the shop has (a sum, not a
// page), so it gets a bucket of its own on the payments page's terms: sixty a
// minute per seller account, far past a person working the page and still a bound
// on a loop. Written inline where the route is registered for the reason the
// payments read above records.
router.get(
  "/seller/wallet",
  isAuthenticated,
  isSeller,
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: new RedisRateLimitStore("order-seller-wallet"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) =>
      req.seller?.id
        ? `seller-${req.seller.id}`
        : `ip-${ipKeyGenerator(String(req.ip ?? ""), 56)}`,
    message: {
      success: false,
      message: "Too many wallet refreshes. Please wait a minute and try again.",
      retryAfter: 60,
    },
  }),
  getSellerWallet
);

// Where a seller's money is paid to, and asking to be paid.
//
// The two writes that change a destination, and the one that asks for money, carry
// requireRecentReauth on top of the session: a password re-entry inside the last fifteen
// minutes, recorded per session by packages/libs/auth/recent-reauth.ts. Without one they
// refuse with REAUTH_REQUIRED, which is the code the seller screen acts on by asking for the
// password. The check is a guard, not a flag in a body, so a route added later cannot
// forget to look at it and pass. The withdrawal request carries it for the same reason the
// destination writes do: a stolen session must not be able to turn a balance into a payout
// to a wallet it chose.
//
// Every route here carries the existing limiter helper (middleware/rateLimiter.ts), keyed on
// the seller account rather than the address: two shops behind one office share an address,
// and a seller who changes network must not get a fresh allowance. The writes get the
// tighter ceiling because each costs an encryption and an audit row, and the withdrawal
// request the tightest, because it is the one that asks for money.
const sellerPayoutKey = (req: any) =>
  req.seller?.id
    ? `seller-${req.seller.id}`
    : `ip-${ipKeyGenerator(String(req.ip ?? ""), 56)}`;

// One bucket per route, by name. Two reasons for that shape rather than the shared helper
// the block below used to carry: static analysis only counts a limiter it can see applied
// to the route, and a bucket shared by two routes limits neither of them the way its name
// says. The ceilings are argued rather than copied - a seller asking for money is refused
// after ten requests in an hour with a sentence that says so, because each one costs an
// encryption, a cap read and a row; a refresh is sixty a minute, far past a person working
// the page and still a bound on a loop; and an admin reading the queue gets thirty a minute,
// keyed on the admin account so two admins behind one office do not share an allowance.
const payoutDestinationsReadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  store: new RedisRateLimitStore("order-seller-payout-read"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: sellerPayoutKey,
  message: {
    success: false,
    message: "Too many payout detail refreshes. Please wait a minute and try again.",
    retryAfter: 60,
  },
});
const payoutDestinationWriteLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  store: new RedisRateLimitStore("order-seller-payout-write"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: sellerPayoutKey,
  message: {
    success: false,
    message:
      "Too many payout detail changes. Please wait a minute before adding or changing another destination.",
    retryAfter: 60,
  },
});
const payoutDestinationArchiveLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  store: new RedisRateLimitStore("order-seller-payout-archive"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: sellerPayoutKey,
  message: {
    success: false,
    message:
      "Too many payout destination removals. Please wait a minute before removing another destination.",
    retryAfter: 60,
  },
});
const withdrawalsReadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  store: new RedisRateLimitStore("order-seller-withdrawal-read"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: sellerPayoutKey,
  message: {
    success: false,
    message: "Too many withdrawal refreshes. Please wait a minute and try again.",
    retryAfter: 60,
  },
});
const withdrawalRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  store: new RedisRateLimitStore("order-seller-withdrawal-write"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: sellerPayoutKey,
  message: {
    success: false,
    message:
      "You have tried to withdraw ten times this hour. Wait an hour before trying again.",
    retryAfter: 3600,
  },
});
// The two routes the decide path adds get their own buckets, built the way the withdrawal
// routes above are: a named express-rate-limit instance with its own store, because that is
// the shape static analysis counts and because a bucket shared between two routes limits
// neither of them the way its name says.
const adminWithdrawalDecideLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  store: new RedisRateLimitStore("order-admin-withdrawal-decide"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    req.admin?.id || req.user?.id
      ? `admin-${req.admin?.id ?? req.user?.id}`
      : `ip-${ipKeyGenerator(String(req.ip ?? ""), 56)}`,
  message: {
    success: false,
    message: "Too many withdrawal decisions. Please wait a minute and try again.",
    retryAfter: 60,
  },
});
const withdrawalCancelLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  store: new RedisRateLimitStore("order-seller-withdrawal-cancel"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: sellerPayoutKey,
  message: {
    success: false,
    message:
      "You have cancelled ten requests this hour. Wait an hour before cancelling another, or let this one stand and the platform will decide it.",
    retryAfter: 3600,
  },
});
const adminWithdrawalsQueueLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  store: new RedisRateLimitStore("order-admin-withdrawals"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    req.admin?.id || req.user?.id
      ? `admin-${req.admin?.id ?? req.user?.id}`
      : `ip-${ipKeyGenerator(String(req.ip ?? ""), 56)}`,
  message: {
    success: false,
    message: "Too many withdrawal queue reads. Please wait a minute and try again.",
    retryAfter: 60,
  },
});

// The shops-without-a-live-destination read gets its own bucket rather than the queue's: it is a
// second request on the same page load, and sharing the queue's thirty-a-minute would have halved
// the page loads an admin gets without telling them why.
const adminShopsWithoutALiveDestinationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  store: new RedisRateLimitStore("order-admin-shops-without-live-destination"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    req.admin?.id || req.user?.id
      ? `admin-${req.admin?.id ?? req.user?.id}`
      : `ip-${ipKeyGenerator(String(req.ip ?? ""), 56)}`,
  message: {
    success: false,
    message: "Too many reads of the shops with no live destination. Please wait a minute and try again.",
    retryAfter: 60,
  },
});

router.get(
  "/seller/payout-destinations",
  isAuthenticated,
  isSeller,
  payoutDestinationsReadLimiter,
  listPayoutDestinations
);
router.post(
  "/seller/payout-destinations",
  isAuthenticated,
  isSeller,
  sellerCsrf,
  payoutDestinationWriteLimiter,
  requireRecentReauth("payout_destination"),
  createPayoutDestination
);
router.delete(
  "/seller/payout-destinations/:id",
  isAuthenticated,
  isSeller,
  sellerCsrf,
  payoutDestinationArchiveLimiter,
  requireRecentReauth("payout_destination"),
  archivePayoutDestination
);
router.get(
  "/seller/withdrawals",
  isAuthenticated,
  isSeller,
  withdrawalsReadLimiter,
  listShopWithdrawals
);
router.post(
  "/seller/withdrawals",
  isAuthenticated,
  isSeller,
  sellerCsrf,
  withdrawalRequestLimiter,
  requireRecentReauth("payout_destination"),
  requestWithdrawal
);
// The queue of what is waiting to be paid. Read-only and masked: an admin cannot edit a
// destination anywhere in this service. The handler selects each row's methodId only to look
// up the destination's age, the name on the account and whether that account has been checked,
// and strips the id before answering, so the payload carries those facts and never the id - no
// route acts on a destination id handed to an admin.
router.get(
  "/admin/seller-withdrawals",
  isAuthenticated,
  isAdmin,
  adminWithdrawalsQueueLimiter,
  adminWithdrawalQueue
);
// The shops that cannot withdraw at all - every destination retired, or none saved - which the
// queue cannot show because it lists requests. Read-only, and its own shape: a shop with a
// balance and no request is not a queue row, and a bigger queue payload would have made one
// count mean two things.
router.get(
  "/admin/shops-without-a-live-destination",
  isAuthenticated,
  isAdmin,
  adminShopsWithoutALiveDestinationLimiter,
  adminShopsWithoutALiveDestination
);
// The platform's decision on one request. Every action is legal from exactly one state and
// the write is a conditional update on it, so two admins working the queue at once produce
// one transition and the second is told the request already moved.
router.post(
  "/admin/seller-withdrawals/:id/decide",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWithdrawalDecideLimiter,
  requireRecentAdminMfa,
  adminDecideWithdrawal
);
// Recording that the account a payout is going to was checked against the seller's reviewed
// identity. Keyed on the request, never on a destination id: the queue strips the id, and no
// route acts on a destination id handed to an admin. The decision route refuses approve and
// pay until this has been recorded, so this is the way through the promise, not a side door
// around it.
//
// The check gets its own bucket, because it is its own action: an admin checking three accounts
// before approving one must not eat into the clicks the decision route exists for. It runs in
// front of the guards, keyed on the address, for the reason the blog limiters record - a limiter
// behind the auth guard is behind the thing it protects, and the analysis that decides whether a
// route is rate-limited only counts a limiter in front of the authorization it guards. The
// account is not known this early, so the key is the caller's address, IPv6 folded to its /56
// and counted in Redis so replicas share one bucket.
router.post(
  "/admin/seller-withdrawals/:id/verify-account",
  rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    store: new RedisRateLimitStore("order-admin-withdrawal-check"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => `ip-${ipKeyGenerator(String(req.ip ?? ""), 56)}`,
    message: {
      success: false,
      message: "Too many account checks. Please wait a minute and try again.",
      retryAfter: 60,
    },
  }),
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  requireRecentAdminMfa,
  adminVerifyWithdrawalDestination
);
// The seller's own way out of a request they no longer want. Only their own, only pending,
// and the row stops counting toward the caps the moment it lands.
router.post(
  "/seller/withdrawals/:id/cancel",
  isAuthenticated,
  isSeller,
  sellerCsrf,
  withdrawalCancelLimiter,
  // Cancelling is a money decision too: it is the seller taking a claim off the queue, and
  // the same guard the request route carries applies to it.
  requireRecentReauth("payout_destination"),
  sellerCancelWithdrawal
);
// The one order the list links to. getOrderDetails already refuses an order whose
// userId is not the caller's, so a closed account reads its own and nothing else.
// The two reads a buyer's own order pages make, and the two a closed account can
// now reach. Neither carried a limiter. CodeQL counted that as a new alert only
// when these lines changed - it counts an alert as new when the line moves, not
// when the gap appears - but the hole predates this row and it sits on exactly
// the two routes the closed-account allowance opens up.
//
// One bucket for both: opening an order from the list is two calls, and a person
// reloading a slow page should not spend two allowances to do it. Sixty a minute
// per account is far past a person working their orders - every caller makes one
// call per view and nothing polls these two - and still a bound on a loop. Keyed
// on the account after isAuthenticated, so two buyers behind one carrier NAT do
// not share a bucket, and a signed-in account cannot get a fresh one by changing
// network.
//
// Written inline at each registration rather than built above as a const, for
// the reason the payments read above records: static analysis only counts a
// limiter it can see constructed where the route is registered.
router.get(
  "/get-order-details/:id",
  allowClosedAccountOrderReads,
  isAuthenticated,
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: new RedisRateLimitStore("order-buyer-reads"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) =>
      `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
    message: {
      success: false,
      message: "Too many order page loads. Please wait a minute and try again.",
      retryAfter: 60,
    },
  }),
  getOrderDetails
);
router.get("/whatsapp-link/:orderId", isAuthenticated, getOrderWhatsAppLink);
// A seller moving an order through its statuses: one click per parcel, so a
// seller catching up on a backlog is dozens a minute at most. Thirty sits above
// that and still covers bulk shipping - and the ceiling is not about the seller's
// own throughput, because this handler writes the buyer a notification: every
// call it allows fans out to somebody who did not ask for it. Its own bucket,
// keyed on the seller account after the guard.
const sellerOrderStatusRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  store: new RedisRateLimitStore("order-seller-status"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
  message: {
    success: false,
    message: "Too many order status updates. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});
// The last step of this ladder is money. Delivered is what starts the shop's payout into the
// wallet (the earning row updateDeliveryStatus writes after its claim), so the person the money
// moves to is the person asserting the parcel arrived - a session minted by a password is not
// enough to assert it, and this route was the one seller door onto that transition without the
// password re-entry the four routes above carry (packages/middleware/requireRecentReauth.ts).
// On the whole ladder rather than on the Delivered step alone: one route serves every step, and a
// session that can walk a parcel up to the last click is the same session asking for the money.
// Its own sentence, because this route changes no destination. The admin door on the same handler
// carries requireRecentAdminMfa instead.
router.put(
  "/update-status/:orderId",
  isAuthenticated,
  isSeller,
  sellerCsrf,
  sellerOrderStatusRateLimiter,
  requireRecentReauthSaying(
    "order_money",
    "Confirm your password before marking an order delivered: the delivery is what releases this shop's money."
  ),
  updateDeliveryStatus
);
// Admins move any shop's order. The seller route above refuses them ("You are
// not a seller"), which left the admin order screen with no working control.
// The same action on another shop's order, which is a correction rather than a
// day's work: an operator has no reason to be in that list at a run, so the
// ceiling is half the seller's. Its own bucket, so correcting an order does not
// spend a seller's allowance or another admin route's.
const adminOrderStatusRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  store: new RedisRateLimitStore("order-admin-status"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
  message: {
    success: false,
    message: "Too many order status changes. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});
router.put(
  "/admin-update-status/:orderId",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminOrderStatusRateLimiter,
  requireRecentAdminMfa,
  updateDeliveryStatus
);
// Undoing one delivery step. A separate route rather than a flag on the one above: the forward
// route refuses to go backwards on purpose, and a correction is its own fact with its own
// rules - a reason is required, one step at a time, and it refuses when money is attached to
// the delivery. Same guards as the forward admin route, because a reversal resets the seller's
// release clock.
router.post(
  "/admin-reverse-status/:orderId",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminOrderStatusRateLimiter,
  requireRecentAdminMfa,
  reverseDeliveryStep
);
router.put("/verify-coupon", isAuthenticatedFresh, hasUserAccount, userCsrf, couponRateLimiter, verifyCouponCode);
// A buyer cancelling an order they own. A person has a handful in flight, and a
// cancel releases stock and can start a refund, so the ceiling is how many
// cancellations a person could legitimately mean in a minute - a few - with room
// for the retry after a failed one. Ten, not the twenty the case actions use:
// this is a buyer, not a queue worker.
const cancelOrderRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  store: new RedisRateLimitStore("order-cancel"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
  message: {
    success: false,
    message: "Too many cancellation requests. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});
router.put(
  "/cancel-order/:orderId",
  isAuthenticatedFresh,
  hasUserAccount,
  userCsrf,
  cancelOrderRateLimiter,
  cancelOrder
);
// Money-adjacent: confirming delivery is what moves an order into the state the
// seller can be paid from. A buyer confirms once per parcel, and a delivery day
// can be a stack of them, so the ceiling has to sit above a handful - twenty
// covers a stack and a retry - while a loop is still stopped before it can walk a
// buyer's whole order history in a minute.
const confirmDeliveryRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  store: new RedisRateLimitStore("order-confirm-delivery"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
  message: {
    success: false,
    message: "Too many delivery confirmations. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});
router.post(
  "/confirm-delivery/:orderId",
  isAuthenticatedFresh,
  hasUserAccount,
  userCsrf,
  confirmDeliveryRateLimiter,
  confirmDeliveryReceived
);
// The entry to the chargeback path: opening a dispute creates a case, tells the
// seller, and starts a clock. A person disputes the parcel that did not arrive,
// not five of them, so five a minute is above any honest use and far below a
// loop - and the cost of a false dispute is a seller's money held while somebody
// reads it.
const disputeDeliveryRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  store: new RedisRateLimitStore("order-dispute-delivery"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
  message: {
    success: false,
    message: "Too many delivery disputes. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});
router.post(
  "/dispute-delivery/:orderId",
  isAuthenticatedFresh,
  hasUserAccount,
  userCsrf,
  disputeDeliveryRateLimiter,
  disputeDelivery
);
// An admin deciding disputes. This is the money path: a provider refund, a
// refund-state read and a transaction over coupon_redemptions, discount_codes,
// orders and products, plus the admin alerts. Twenty matched the house admin-case
// ceiling, but no operator resolves twenty disputes a minute by hand, so ten buys
// the same throughput with half the blast radius if an admin session leaks.
const resolveDisputeRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  store: new RedisRateLimitStore("order-resolve-dispute"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
  message: {
    success: false,
    message: "Too many dispute decisions. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});
router.post(
  "/resolve-delivery-dispute/:orderId",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  resolveDisputeRateLimiter,
  requireRecentAdminMfa,
  resolveDeliveryDispute
);
// The control the give-up notification tells an admin to use. It sends mail, so
// it carries a limiter of its own: an authenticated loop on this route is a
// mailbox full of confirmations, and it had none at all.
//
// The limiter is written here, as a literal call, rather than built above and
// registered by name: static analysis counts a limiter it can see constructed
// where the route is registered. Its own bucket, because a resend is not a case
// action and an admin working the queue should not spend the resend allowance by
// paging it. Authentication and the role check come first, so the account is what
// is counted, not the address.
router.post(
  "/admin-resend-confirmation/:orderId",
  isAuthenticatedFresh,
  isAdmin, adminCsrf,
  rateLimit({
    windowMs: ADMIN_CASE_LIMIT.windowMs,
    max: ADMIN_CASE_LIMIT.max,
    store: new RedisRateLimitStore("order-admin-resend"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ADMIN_CASE_LIMIT.key,
    message: {
      success: false,
      message: "Too many resend requests. Please wait a minute before trying again.",
      retryAfter: 60,
    },
  }), resendOrderConfirmation
);
// The operator's cancellation: the buyer's own route, run for an admin, so the
// claim, the restock, the coupon release and the refund are one path and cannot
// drift. What it adds is a required reason, kept on the order, and an audit row
// naming the admin. Pre-dispatch only - an order that has been delivered is a
// return, not a cancellation, and returns are not built yet.
// Closing a delivered cash order whose cash was never collected. Not a cancellation: the
// parcel arrived, and the ordinary cancel routes refuse a delivered order on purpose
// (`NON_CANCELLABLE_DELIVERY_STATUSES`). This is the exit the receipt hold leaves open, and it
// is a person's decision because the sweep cannot know whether the cash arrived.
//
// Two registrations rather than one route for either audience: each carries the role guard and
// the CSRF check its own session uses, so neither door accepts the other's token and no
// security check needs widening to serve both. The handler reads `req.role` and, for a seller,
// requires the order's shop to be theirs.
//
// Each door carries two buckets, the way the reconciliation routes do, and they answer different
// questions. The one in front of the guards counts the network: it bounds unauthenticated load on a
// route that is about to read an order for whoever asks, and it is the limiter ahead of the
// authorization check that the static analysis needs to see. The one behind the role guard counts
// the account, and it stays behind because `ADMIN_CASE_LIMIT.key` reads `req.user`
// (middleware/rateLimiter.ts:33-34): in front of the guard that bucket would be the address, which
// is the bucket above it. Per-route stores, so the two counts never share a key.
router.post(
  "/seller/close-uncollected-cod/:orderId",
  rateLimit({
    windowMs: ADMIN_CASE_ADDRESS_LIMIT.windowMs,
    max: ADMIN_CASE_ADDRESS_LIMIT.max,
    store: new RedisRateLimitStore("order-close-uncollected-cod-net"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ADMIN_CASE_ADDRESS_KEY,
    message: { success: false, message: ADMIN_CASE_ADDRESS_MESSAGE, retryAfter: 60 },
  }),
  isAuthenticatedFresh,
  isSeller,
  // The CSRF check sits between the role guard and the account bucket. It reads only
  // cookies, so it needs no account; the bucket does, which is why it stays behind the
  // guard. In front of the bucket, a forged request that can never carry a valid token is
  // refused without spending a slot of the seller's own allowance - the door's 20-a-minute
  // ceiling is small enough that twenty forged attempts would close it for the minute.
  sellerCsrf,
  rateLimit({
    windowMs: ADMIN_CASE_LIMIT.windowMs,
    max: ADMIN_CASE_LIMIT.max,
    store: new RedisRateLimitStore("order-close-uncollected-cod"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ADMIN_CASE_LIMIT.key,
    message: {
      success: false,
      message: "Too many requests. Please wait a minute before trying again.",
      retryAfter: 60,
    },
  }),
  // Closing an order as never collected writes off money this shop is owed: the cash the
  // courier was supposed to bring is the shop's earning, and this door is the seller saying it
  // never arrived. That is a write in the seller's own favour, so a session minted by a password
  // is not enough to assert it - the same password re-entry the payout routes and the delivery
  // step carry (packages/middleware/requireRecentReauth.ts). The admin door below carries
  // requireRecentAdminMfa for the same reason.
  requireRecentReauthSaying(
    "order_money",
    "Confirm your password before closing an order as never collected: that writes off the money this shop is owed for it."
  ),
  closeUncollectedCodOrder
);
router.post(
  "/admin-close-uncollected-cod/:orderId",
  rateLimit({
    windowMs: ADMIN_CASE_ADDRESS_LIMIT.windowMs,
    max: ADMIN_CASE_ADDRESS_LIMIT.max,
    store: new RedisRateLimitStore("order-close-uncollected-cod-net"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ADMIN_CASE_ADDRESS_KEY,
    message: { success: false, message: ADMIN_CASE_ADDRESS_MESSAGE, retryAfter: 60 },
  }),
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  rateLimit({
    windowMs: ADMIN_CASE_LIMIT.windowMs,
    max: ADMIN_CASE_LIMIT.max,
    store: new RedisRateLimitStore("order-close-uncollected-cod"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ADMIN_CASE_LIMIT.key,
    message: {
      success: false,
      message: "Too many requests. Please wait a minute before trying again.",
      retryAfter: 60,
    },
  }),
  requireRecentAdminMfa,
  closeUncollectedCodOrder
);
router.post(
  "/admin-cancel-order/:orderId",
  isAuthenticatedFresh,
  isAdmin, adminCsrf,
  rateLimit({
    windowMs: ADMIN_CASE_LIMIT.windowMs,
    max: ADMIN_CASE_LIMIT.max,
    store: new RedisRateLimitStore("order-admin-cancel"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ADMIN_CASE_LIMIT.key,
    message: {
      success: false,
      message: "Too many cancellation requests. Please wait a minute before trying again.",
      retryAfter: 60,
    },
  }), requireRecentAdminMfa, adminCancelOrder
);
// A closed buyer still reaches the orders they paid for, and only those: the
// marker below is what lets a soft-deleted row be an identity, and it is mounted
// on these two reads and nowhere else. Every write path keeps refusing.
router.get(
  "/get-user-orders",
  allowClosedAccountOrderReads,
  isAuthenticated,
  hasUserAccount,
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: new RedisRateLimitStore("order-buyer-reads"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) =>
      `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
    message: {
      success: false,
      message: "Too many order page loads. Please wait a minute and try again.",
      retryAfter: 60,
    },
  }),
  getUserOrders
);
router.get("/get-recent-orders", isAuthenticated, isAdmin, getRecentOrders);
router.get ("/get-admin-orders",isAuthenticated,isAdmin,getAdminOrders)
// The read side of the same surface. Same window, same 20 a minute, same
// per-account key as the clear route above - built from ADMIN_CASE_LIMIT so the
// two cannot drift - but its own Redis store, because an operator paging the
// queue should not spend the allowance that clears it. A queue that throttles its
// own action is the failure this is meant to avoid.
const reconciliationQueueAdminRateLimiter = rateLimit({
  windowMs: ADMIN_CASE_LIMIT.windowMs,
  max: ADMIN_CASE_LIMIT.max,
  store: new RedisRateLimitStore("order-admin-reconciliation-queue"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ADMIN_CASE_LIMIT.key,
  message: {
    success: false,
    message: "Too many reconciliation queue reads. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});

// The refunds a person has to settle. Read-only: the money is moved from the
// order itself, so the queue cannot become a second place that refunds.
// The same per-admin limiter the case routes use: an authenticated loop must
// not be able to hammer a list this size, and it keys on the account.
router.get(
  "/admin-refunds-needing-attention",
  isAuthenticated,
  isAdmin,
  refundQueueAdminRateLimiter,
  getRefundsNeedingAttention
);
// The orders a person has to decide about: a payment landed after the sweep had
// released their stock, so the stamp says "a person is deciding" and nothing
// automatic touches them. Read-only; the action beside each row is the clear
// route above, which re-checks the units before it completes anything.
router.get(
  "/admin-reconciliation-queue",
  isAuthenticated,
  isAdmin,
  reconciliationQueueAdminRateLimiter,
  getReconciliationQueue
);
// Row 1193. The queue the expiry sweep writes: an order whose payment was still open, or
// whose provider could not be asked, when its window ended. The sweep used to skip those
// orders forever with a warning line as the only trace; now each one is a row here, with a
// reason code, a due time and the person who owns it.
//
// Read-only list, and the two writes beside it record a person and a decision - neither
// completes, cancels, expires nor refunds an order. Whatever the decision says has to happen
// happens through the order's own route, which re-checks the money, the stock and the case
// rules. Its own bucket per route on the same per-account limiter: a queue whose action
// spends the allowance that reads it throttles itself.
//
// Each of the three carries two buckets, and they answer different questions. The one in front of
// the guards counts the network: it bounds unauthenticated load on a route that is about to read
// the database for whoever asks, and it is what the analysis that flags these routes wants - a
// limiter ahead of the authorization check, which is what cleared its three annotations when it was
// measured. The one behind isAdmin counts the account, and it stays behind because
// ADMIN_CASE_LIMIT.key reads req.user: in front of the guard that bucket would be the address,
// which is the bucket above it.
//
// 120 a minute per network is sized for one request per page load and one per action. The queue
// screen loads once in a useEffect and posts on an action, with no refetchInterval, and the admin
// query config that does poll runs at ten minutes. If any of these three routes ever gains a poll,
// this number has to be re-sized: a five-second poll across ten open tabs would spend the bucket on
// idle browsers. It is not raised for the opposite reason: the worst case here is one 60-second
// window with no backoff, so a refusal is a minute of waiting rather than a growing lockout, and
// the account bucket behind the guards is already 20 a minute, six times tighter, so this one
// cannot make a looping client's experience worse. Per-route stores already give the
// multiplication that would otherwise argue for sharing one.
//
// The address is only real when the order service sees the client rather than the gateway, which is
// what TRUST_PROXY unset (the default) gives as long as the gateway is on a private address. Where
// it does not hold - unset with the gateway on a public address - every admin is keyed by the
// gateway and this becomes one shared ceiling of 120 a minute for the whole admin surface. That
// failure is a shared bucket, not a bypass. DEPLOY.md carries the same requirement beside
// TRUST_PROXY.
const reconciliationWorkItemsReadRateLimiter = rateLimit({
  windowMs: ADMIN_CASE_LIMIT.windowMs,
  max: ADMIN_CASE_LIMIT.max,
  store: new RedisRateLimitStore("order-admin-reconciliation-work-items"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ADMIN_CASE_LIMIT.key,
  message: {
    success: false,
    message: "Too many reconciliation queue reads. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});
const reconciliationWorkItemTakeRateLimiter = rateLimit({
  windowMs: ADMIN_CASE_LIMIT.windowMs,
  max: ADMIN_CASE_LIMIT.max,
  store: new RedisRateLimitStore("order-admin-take-reconciliation-work-item"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ADMIN_CASE_LIMIT.key,
  message: {
    success: false,
    message: "Too many queue claims. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});
const reconciliationWorkItemDecideRateLimiter = rateLimit({
  windowMs: ADMIN_CASE_LIMIT.windowMs,
  max: ADMIN_CASE_LIMIT.max,
  store: new RedisRateLimitStore("order-admin-decide-reconciliation-work-item"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ADMIN_CASE_LIMIT.key,
  message: {
    success: false,
    message: "Too many queue decisions. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});
router.get(
  "/admin-reconciliation-work-items",
  rateLimit({
    windowMs: ADMIN_CASE_ADDRESS_LIMIT.windowMs,
    max: ADMIN_CASE_ADDRESS_LIMIT.max,
    store: new RedisRateLimitStore("order-admin-reconciliation-work-items-net"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ADMIN_CASE_ADDRESS_KEY,
    message: { success: false, message: ADMIN_CASE_ADDRESS_MESSAGE, retryAfter: 60 },
  }),
  isAuthenticated,
  isAdmin,
  reconciliationWorkItemsReadRateLimiter,
  getReconciliationWorkItems
);
router.post(
  "/admin-reconciliation-work-items/:id/take",
  rateLimit({
    windowMs: ADMIN_CASE_ADDRESS_LIMIT.windowMs,
    max: ADMIN_CASE_ADDRESS_LIMIT.max,
    store: new RedisRateLimitStore("order-admin-take-reconciliation-work-item-net"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ADMIN_CASE_ADDRESS_KEY,
    message: { success: false, message: ADMIN_CASE_ADDRESS_MESSAGE, retryAfter: 60 },
  }),
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  reconciliationWorkItemTakeRateLimiter,
  takeReconciliationWorkItem
);
router.post(
  "/admin-reconciliation-work-items/:id/decide",
  rateLimit({
    windowMs: ADMIN_CASE_ADDRESS_LIMIT.windowMs,
    max: ADMIN_CASE_ADDRESS_LIMIT.max,
    store: new RedisRateLimitStore("order-admin-decide-reconciliation-work-item-net"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ADMIN_CASE_ADDRESS_KEY,
    message: { success: false, message: ADMIN_CASE_ADDRESS_MESSAGE, retryAfter: 60 },
  }),
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  reconciliationWorkItemDecideRateLimiter,
  requireRecentAdminMfa,
  decideReconciliationWorkItem
);
// A person paid the buyer; this records it so the row leaves the queue. The hand payout is
// one of the three actions that need a code entered in the last fifteen minutes: it is a
// person asserting that money left an account, and the ledger row it writes is what the
// reconciliation job trusts.
router.post(
  "/admin-settle-refund/:orderId",
  isAuthenticatedFresh,
  isAdmin, adminCsrf,
  refundQueueAdminRateLimiter, requireRecentAdminMfa, settleManualOrderRefund
);
// A person saying a cancelled order's refund left by hand and was never recorded here
// (row 1442). Same guard as the settle beside it: it is an assertion that money moved,
// and it is the only writer of the declaration the refund sweep reads to stay away.
router.post(
  "/admin-declare-hand-payout/:orderId",
  isAuthenticatedFresh,
  isAdmin, adminCsrf,
  refundQueueAdminRateLimiter, requireRecentAdminMfa, declareHandPayoutUnrecorded
);
// The one action that clears a reconciliation stamp (row 206/215). It re-checks
// the units at the moment of clearing, because clearing puts the order back in
// front of the completion path, so a blind clear would complete an order whose
// stock is not there. Admin-only, with a reason, and its own bucket on the same
// per-account limiter the case and refund-queue routes use.
// Built in this file, like the refund queue's limiter above, and by name rather
// than inline: that is the shape the repository's static analysis recognises as a
// rate limiter on the route.
const reconciliationAdminRateLimiter = rateLimit({
  windowMs: ADMIN_CASE_LIMIT.windowMs,
  max: ADMIN_CASE_LIMIT.max,
  store: new RedisRateLimitStore("order-admin-clear-reconciliation"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ADMIN_CASE_LIMIT.key,
  message: {
    success: false,
    message: "Too many reconciliation clears. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});
router.post(
  "/admin-clear-reconciliation/:orderId",
  isAuthenticatedFresh,
  isAdmin, adminCsrf,
  reconciliationAdminRateLimiter, requireRecentAdminMfa, clearReconciliation
);
// Cash that reached the platform for a cash on delivery order. The one money
// movement a person records by hand, because the courier holds the buyer's cash in
// between: until it is counted, the seller's wallet does not hold it. Guarded on
// the order not already carrying a remittance, so a retry or a second admin lands
// on the same one remittance. Its own bucket on the same per-account limiter the
// reconciliation clear uses.
// The buyer's receipt recorded on their behalf, after a call. The buyer's own tap is the anchor the
// release clock runs from and the seller cannot write it; an admin who spoke to the buyer is the
// second witness this platform otherwise lacks, since there is no carrier integration. It is a
// money action on somebody else's word, so it carries a mandatory reason, an audited order-log event
// naming the admin and the value it replaced, and a record the buyer sees on their own page.
router.post(
  "/admin-confirm-receipt/:orderId",
  isAuthenticatedFresh,
  isAdmin, adminCsrf,
  reconciliationAdminRateLimiter, requireRecentAdminMfa, recordReceiptForBuyer
);
router.post(
  "/admin-cash-remitted/:orderId",
  isAuthenticatedFresh,
  isAdmin, adminCsrf,
  reconciliationAdminRateLimiter, requireRecentAdminMfa, recordCashRemittance
);
// The third outcome for a stamped order: the chargeback was lost, so the money is
// the bank's and there is nothing to complete and nothing to refund. It records
// what the bank took and clears the stamp, and its own bucket on the same
// per-account limiter the clear uses - a day of closing losses must not spend the
// allowance that completes orders.
const lostChargebackAdminRateLimiter = rateLimit({
  windowMs: ADMIN_CASE_LIMIT.windowMs,
  max: ADMIN_CASE_LIMIT.max,
  store: new RedisRateLimitStore("order-admin-close-lost-chargeback"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ADMIN_CASE_LIMIT.key,
  message: {
    success: false,
    message: "Too many chargeback closes. Please wait a minute before trying again.",
    retryAfter: 60,
  },
});
router.post(
  "/admin-close-lost-chargeback/:orderId",
  isAuthenticatedFresh,
  isAdmin, adminCsrf,
  lostChargebackAdminRateLimiter, requireRecentAdminMfa, closeLostChargeback
);
router.post(
  "/admin-reduce-refund-to-bank-figure/:orderId",
  isAuthenticatedFresh,
  isAdmin, adminCsrf,
  lostChargebackAdminRateLimiter, requireRecentAdminMfa, reduceRefundToBankFigure
);
router.get("/analytics/seller-abandonment", isAuthenticated, isSeller, getSellerAbandonmentAnalytics);
router.get("/analytics/admin-abandonment", isAuthenticated, isAdmin, getAdminAbandonmentAnalytics);
export default router;
