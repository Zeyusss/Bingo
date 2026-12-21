# Bingo work queue: money-path and security rows

Built 2026-12-06 09:59 EET at master `79b8ac6`, re-stamped to `ce03604` at 10:39 EET (#522, #523, #525, #526, #527 and #531 merged). Targeted closure check at `43d93bc` at 10:03 EET closed 117/121/201 and removed the #520 gate; unrelated anchors below retain their earlier snapshot. Every `file:line` below was re-read at that sha or at 0888671 and re-stamped where #521 moved a line, not copied from the frozen audit - the audit's numbers are stale in places (row 6's evidence cited five line numbers that predate #432, which is why row 6 read as open for a day).

43 open rows (plus two withdrawn notes, 209 and 218, which are not dispatchable), from both lists (rows 108+ and the frozen 107-row audit). **50 still need a scope:** 232 and 233 are fixed on #535's head `559b54c`, 236 is in flight on #530, all waiting on merges. Added since the first build: 212-214, 220-239; 215 is one fix with 206, 216/217 re-confirm 12/123, 219 folds into 29. Closed: 202 (#534), 96 (#532), 19, 28, 200 (#526), 27 (#527), 149/196/198 (#525), 194 (#523), 117/121/201 (#520), 199 (#522), 185 on the controller surface only (#531); 15 is half-closed by #526.

**Owner hint** is one word: `code`, `design`, `settings` or `Zeyad`. Rows that are not simply code are at the bottom, out of the blocks.

**Already fixed and therefore absent:** 56, 178, 188, 189, 192, 193 (rows 108+/audit closed tonight, each with its sha in `/downloads/bingo-rows-108-plus.md`), and the audit's 22 closed rows. If a row you expected is missing, it is closed, not forgotten.


**A pushed head with no PR is not a candidate:** it has no runs and never will until a PR exists, so it is not a wait and must not be offered as one.

## Measured and withdrawn

- 218 - Cart "broken payment-methods image": **does not reproduce.** The asset is present and valid at `apps/user-ui/public/assets/AddToCart/payment-methods.webp` and is the only reference to that path; the file is a JPEG named `.webp`, which `next/image` decodes by content. The empty box was the scope's fixture with no `public` directory. Dropped.

## Process rows that gate every block
- **391** (108+) - **CAPABILITY GAP, not a defect: no HTTP-level route test exists anywhere in the repo, so no route is proven end to end.** No supertest dependency, no test boots a service router. The CSRF mounts are covered by a middleware spec with a fake req/res plus the static route checker naming a route whose mount is dropped; neither exercises the mount, the guards or the status a client gets. **The row:** one PR adding a harness that boots a real service with Mongo, Prisma and Redis, so all six services get a real route test from one place. **Until it exists, no route is proven end to end: the register's green means read and judged, not proven by a request.** Provenance: the security scope's answer on #655, reported in review 17:49; not read by me. Related: 326, 327, 203, 208, 304.
 - owner: `code` - unassigned; the maintainer dispatches (capability row, not implementation work to pick up blind)

- 209 - Withdrawn, not a defect: the four DOM suites do run. `jest-environment-jsdom ^30.5.2` is declared at `apps/admin-ui/package.json:27` and hoists to the root lock (`package-lock.json:17162`), and the hygiene scope ran all four on `0888671` and `79b8ac6`: 4 suites, 16 tests, none skipped. The original claim came from a sandbox missing the dependency. Kept here as a warning: a Jest environment error in a thin sandbox is not evidence about the repo.
 - **203** (specs that test their own copy of the wiring) and **208** (the shared-module mock hiding a wrong logger method) remain open in the main list and are unaffected.

## Count: this file's numbering from 13:10; the earlier `634236cd` stamp kept below for the record

**43 rows closed since 00:00**, each verified by reading code at `cd978a28` and confirming the closing commit is an ancestor of master. The 26 from the 0551411 stamp, plus: 226, 227, 230 (#537 `f0446507`), 237 (#542 `322d88ec`), 17 (#539 `152a90e4`), 104 (#540 `4130d783`), 240 (#546 `ca8ec104`), 238 and 239 (#547 `6d04431e`), 18 (#536 `74c6abb6`), 16 (#538 `634236cd`).

**Partials, counted separately: none.** 185 closed at 15:52 (its half is row 228), and 244 and 247 are **void** as of 16:29 - the database starts empty, so there is nothing to backfill. The earlier list (12, 15, 185, 234, 244) is superseded by their closures and by that decision.

**CURRENT, 17:42 at `7b5dfbaa`: 99 closed of 243, 6 void (241, 244, 247, 276, 277, 310), 6 partial (283, 299, 305, 314, 332, 347), 132 open.** Closed since the 95 stamped at 17:28: 360, 316, 266, 328. 299 moved to partial (the blog service, 1 of 6). Rows added since the 239: 361, 362, 363, 364, 365, 366, 367 (312 and 313 were closed as not defects at 17:30; 206 was never open and is a correction, not a closure). **Free-dispatch is not restated:** a recount against master is owed. Assigned and in flight: 314 (payment scope), 316's retry 359 (orders scope), 279 (lifecycle scope), 299 (the security scope), 347's DEPLOY.md check and the two checker weaknesses (route-guard scope), 353, 354, 362, 361 (hygiene scope). Held: 330, 331, 332, 333; #632 held on 367's guard. Decisions with Zeyad: 356, 358, 363, 367. Next free row number: 368. **Open remaining: 41** (superseded, kept for the record), plus the partials above. **In the report's form, from 2026-12-06 13:10: 32 closed of 161, 4 partial, 125 open, 44 dispatchable.** The denominator is this file's numbering, not the audit's 108 - the two lists double-counted, because the audit's 107 findings carry no row numbers and several rows carried here as "108+" are those findings renumbered (the mapping is at the top of `/downloads/bingo-rows-108-plus.md`: audit 107 is 278, 106 is 138, 34 is 261/262, 104 is 104, 101 is 268, 90 is 276/277). **"N من 108" is retired.** **Stamp at 13:52 at `3404445e`: the figures that stood at that stamp were overwritten by a bad replace at 16:32 and are not reconstructed here - the 14:20 stamp below carries the last recorded figures before tonight's passes. Recorded rather than quietly repaired, because a stamp that says something it did not say is worse than one that admits a gap.** **Re-stamped 15:41 at `5864de4f`.** 301 closed (#602) and 318 closed on its comment half (#601 - the drop follow-up is still outstanding). Row **330** added: the replaced-session fallback is untested and its gate breaks when the deferred operator cancel ships. Row **331** added at 15:43: the four-field drop, blocked on live-database access. Rows **332**/**333** added at 15:47: CodeQL cannot see the repo's limiters, and CodeQL does not run on the default branch. **The database starts empty by decision (2026-12-06 16:29):** Zeyad is building on a new, empty database, so 241, 244, 247, 276, 277, 310 and the data half of 311 are **void** - nothing to backfill. The surviving rule is **346**; what an empty database needs is **347** (there is no seed, and no way to create the first admin). Row **185 closed** at 15:52 (its half is row 228, where-lines corrected); **247 code-closed** by #558, residue is the 244/310 backfill. Rows **334**/**335** added at 15:49: the route-guard checker rejects a correct limiter name, and the workflow actions still target Node.js 20. **Re-stamped 15:38 at `613656e7`.** Rows **328** and **329** added from CodeQL's read of #596; 299 carries that evidence and the merge-with-red decision. 328's count is corrected from the report: 12 of the 17 flagged routes have no limiter and 5 carry one CodeQL does not recognise. **Re-stamped 15:33 at `613656e7`.** 275 and 296 closed; #589 closes no row. Rows **322-327** added: 322 the unpinned CSRF wrapper on the refresh POST (guard, near the top of that bucket), 323 the 403 rendering drift, 324 the COD cancel writing a refund owed for money never collected (money), 325 the COD switch the client never reads, 326 and 327 the CSRF flow coverage and the harness's CSRF-cookie pick (both the security scope). **Re-stamped 15:17 at `76c44942`.** **310 decided:** the backfill runs and the figure does not change - it closes 309/310/311/312/313 in one run against the live database, and it is blocked on that database, not dispatchable. **317 decided:** leave both columns; one comment line above each field in `prisma/schema.prisma` naming it unused closes it, hygiene scope. The data-layer audit's 13 findings are rows **309-321**, each with an owner and a run order; 310 (legacy-order revenue) and 317 (drop or wire `orders.discount`/`shippingFee`) are decisions for the maintainer, and 315 should be folded into 220. Its four clean bills got no row. **Re-stamped 15:13 at `76c44942`.** Two closed by reading code at the head: **302** (#597 `76c44942` - every candidate is tried now, the bearer stays a no-cookies fallback and the code argues why) and **294** (#593 `22f1b441` - the buyer inbox paging is per thread, joining #544's seller half). 308 was added at 15:08 and waits on #595/#596.. **Re-stamped 15:08 at `c9ec9a33`.** Row **308** added: the session-recovery toast expires in four seconds while the condition persists, and neither console's `showToast` takes an id, so the failing requests stack identical toasts - it is open but **not in the dispatchable count until #595 and #596 land**.. **Re-stamped 14:53 at `c9ec9a33`.** #594 `c9ec9a33` closes **half of 275** - the socket now reads all three names from the map, with a spec - and leaves the literal-name drift at `logout-sessions.ts:17-19` and the logger's `admin-socket-auth.ts:51` open. 302 is dispatched as **#597** (head `a0ce5733`, off `c9ec9a33`), with the review's sentence now the first line of its record.. **Re-stamped 14:50 at `8b698367`** (master unmoved since 14:31). New from the UI review's #593 render: **306**, Load Previous snaps the buyer inbox to the bottom (the seller inbox escapes it only because its effect is keyed on `message.length`, the draft, not `messages` - a typo not to copy), and **307**, offset paging with no tiebreaker, so a message can be skipped with nothing failing.. **Re-stamped 14:42 at `8b698367`.** 270 is **decided** (net of refunds, labels must say what they sum; 284 and 293 ride along) and awaits dispatch with the file list in its row. Row **305** added: both reconcile jobs skip a group they cannot read instead of failing, so a connector change would write zeros (orders scope, after #572 and the backfill). Decision list is four: 11, 25, 205, 221.. **Re-stamped 14:40 at `8b698367`.** 243 is closed whole (see its entry: #555 asserted the shape, #579 `8b698367` exercised both arms and fixed the withheld release). New: **303** the admin-ui `isLoggingOut` latch never clears, so a sign-out on `/` leaves every later 401 rejected without a refresh attempt; **304** the typecheck gate covers 10 projects and excludes three UI apps and three services - the new **gate** bucket, unowned, and it does not displace anything in the money list.. **Re-stamped 14:29.** Row **302** recorded in its measured form: the websocket handshake verifies only the first access cookie it finds, so a dead cookie in front of a live one refuses the session, with the probe the scope ran against the fixed branch (chatting-service scope, next after #593 and #594). 301 is the chatting-service scope's next run, so it is open and not in the dispatchable count.. **Re-stamped 14:28.** 222 and 283 are decided and dispatched (hygiene scope, behind 273), so the decision list is five: 11, 25, 205, 221, 270, with 284 and 293 behind 270. 299 gained the seller-service half and the middleware-location decision. Row **301** added: the buyer inbox loses a paged-back thread on a browser reconnect (chatting-service scope, after 275).. **Re-stamped 14:20 at `424d300e` (#587).** Closed this pass, each by reading code at that head: 231, 260, 261, 262, 263, 264, 271, 280, 281, 286, 291. Rows 297 (the seven CodeQL CSRF alerts on auth main.ts) and 298 (an admin row demoted to user with no confirmation) added. 296 is dispatched to the seller-ui scope and 295 to the hygiene scope, both in review, so neither is offered.. What moved since 13:43: **234** closed whole (#543 `7e0de957`, six `notAwaitingReconciliation` arms, plus #573 `3404445e`, which proves the stamp holds when it lands between the sweep's page read and its claim; the sweep's page filter carries the arm at `order-lifecycle.job.ts:473` and the lost-webhook claim at `:335`), **269** closed (#556 `2888ff97`, `isCashOnDelivery(order.paymentMethod)` at `admin-ui/src/app/dashboard/payments/page.tsx:290`), **274** closed (#567 `755eed19`, the top-selling lines now filtered by `order: saleOrderWhere()` at `seller-service/src/utils/dashboardData.ts:561`), **248** closed as a note (a disagreement between two models of the same row, not a reachable bug), and **242**'s citation replaced by the payment scope's own measurement: exactly two writes of `status: abandoned` in the claim paths, `:807`/`:825` and `:1350`/`:1368`, both carrying `AND: [unset("needsReconciliationAt")]` - the row's own line numbers were stale. Rows **291**, **292**, **293** and **294** added, with two premises corrected before writing: 291 is the users page (the withdraw modal edits name and email only and blanks nothing), and 292's fix is not a pass-through because the server has no role filter. **294** is the seller-inbox pager, fixed on #544's head and open on the buyer inbox. What moved: **282** closed (#566 `f553dea7` - the unstored-session stamp now carries `AND: [unset("needsReconciliationAt")]` at `payment.ts:1204-1210`, and the commit says plainly it is a guard for an unreachable state, not a live fix), **225c** closed (#568 `e92a64df` - a `tv` mismatch now clears the presented role's refresh cookie at `user-auth.ts:470`), and **276**'s comment defect closed by #565 `d07127bb` (comment only; the row stays open on the backfill, as that commit says). **290** added - the pre-deploy `COOKIE_SAME_SITE` check, owner `settings`, not dispatchable: unset everywhere the repo can see, production value unknown, and the cookie-auth CSRF answer rests on `SameSite=Lax` with a backstop that passes no-Origin and ignores GET. **289** added - state-changing writes behind cookie-authenticated GETs, measured by the security scope's scan with its scope recorded (three services on the first pass, all eight on the second), the backstop ignoring GET by design, and the checker rule that would stop the next one. **237**'s closure note now records answered-with-controls and the width of the search behind it. **283**'s premise is confirmed rather than reported: #562 `64748ee2` sends the admin list's buyer as `{id, name}` and the detail sends no buyer at all. **287** added - the listing-page URL loop, four pages replacing their own query string from a filter effect plus a fifth (`shops`) with the same shape, on the maintainer's decision that the #509 partial keeps 185. **288** added - the ALLOWED register still trusts prose, so an entry with a guard-naming reason and no `guard` field waives unconditionally; the residual of 158 and the same class as 246. Earlier stamp, kept for the record - **13:28 at `15937076`: 37 closed of 166, 5 partial (185, 225, 234, 244, 247), 124 open, 44 dispatchable.** What moved: **158** closed (#553 `15937076`, the route-guard checker now fails when an ALLOWED entry's named guard is missing from the route), **278** closed (#561 `48935b63`, the session generation is signed into the refresh token and checked before minting - the fix the row itself named), **225** became partial (225b closed by the same commit; 225a is the ordering and the missing invariant in the four password paths, now with a much smaller security consequence because a bump alone invalidates refresh tokens), and rows **285** and **286** added on the session/cookie edge (client sign-out that leaves a usable cookie; the unverifiable-token branch that never clears the dead one). Earlier stamp, kept for the record - **13:22 at `94ac8dec`: 35 closed of 164, 4 partial (185, 234, 244, 247), 125 open, 43 dispatchable.** What moved: **223** closed (#556 `2888ff97`, the `failed` view answers from the session's orders now), **242** closed whole (#559 `43bb4b76` replaced arm + #549 `28515e19` sweep arm - my earlier "`payment.ts:725` is still bare" was the same site before #559 rewrote it in place, not a second one), **243** closed (#555 `ad080a1f`, tests only, a source-shape scan of every pointer-clearing write). **247** became partial: #558 replaced all four bare relation predicates with the shared clause, but its own measurement says the clause cannot match a row written before the column existed, so the harm stands until `scripts/backfill-legacy-defaults.mjs` runs - and it has not. **276 stays open**: the live branch is `{ isDeleted: { not: true } }`, which #558 measured as matching only rows that carry `false`, while the comment it adds above both admin lists says the opposite ("which is $ne and matches an absent field"). **277**'s measurement question is answered - confirmed, no client filter reaches an absent row on a required field, so the fix is the backfill, not code. **280** narrowed by #554: `checkout_closed_with_order` is routed in the verify catch, but `payment_already_succeeded` still falls to `setError` at `checkout/page.tsx:204`. **281 is now material**, not one bit: `sendSessionGone` returns `payment_already_succeeded` or `checkout_closed_with_order` with `details.orderId` (`payment.ts:210-222`, `:233-240`) and is still called before ownership at `checkout.ts:107`, `payment.ts:297` and `payment.ts:1407`. **282** added (the unstored-session `recoveryEmailSentAt` stamp, in flight on the payment scope, so counted but not dispatchable). **283** added (no admin order surface shows the buyer's email - a support gap, a design decision with Zeyad, not dispatchable). **284** added (two different Total Revenue figures on the seller dashboard - design with Zeyad, not dispatchable; cross-references the legacy-row edge that the backfill answers). The 35 closed, listed so the figure is checkable: 117, 121, 129, 140, 149, 150, 152, 161, 184, 194, 196, 198, 199, 200, 201, 202, 206, 210, 212, 213, 214, 223, 226, 227, 230, 232, 233, 235, 236, 237, 238, 239, 240, 242, 243. Per-row evidence for every one is in `/downloads/bingo-rows-108-plus.md`.

**Stamp at `28515e19` (2026-12-06 12:45), superseding the 12:28 count for status only - the numbers do not move.** #549 `28515e19` closes **half of 242**: the sweep's replaced-session claim now carries `AND: [unset("needsReconciliationAt")]` (`payment.ts:1251-1253`). The other claim, the replaced-session branch at `payment.ts:725`, still reads `{ id: replaced.id, status: "pending_payment" }` with no stamp arm, so 242 stays open for that one site. **Partials now: 12, 15, 185, 234, 242, 244.** Four rows added (271-274, displayed numbers, all code-owned, none dispatched). **Three rows stay out of the numbering on purpose:** the seller top-selling `order_items` query, admin user Total Spent and Orders Today are held for the first scope that finishes a PR; the maintainer will supply numbers when that scope is real.

**Titles versus code:** nothing in tonight's titles overclaims. #545's comment scoping is accurate at master; #543's "the one action that can clear it" really does complete through `completeOrders`; #537's "checkout hardening" is delivered; #547 and #546 match their bodies. **The signal that is broken is CodeQL's**, not a title - row 246.

## In flight now, PR by PR (master `ab4c8b9`, checked 2026-12-06 11:02)

Heads as reported in review, not re-measured here. Rows are per each PR's own title or body.

- **#524** `4d672804` - row 129.
- **#528** `aea193c4` - rows 140a/140b, 150, 210.
- **#529** `b8eb4dd9` - rows 184, 13, 14. Row 234 is sequenced behind it.
- **#530** `f962c9df` - row 236 (the admin refund queue equating a live refund with a settled one), plus the refund-state sweep work underneath it. Cites no row in its title.
- **#533** `636f078` - rows 206/215, rebuilt so the clear completes through `completeOrders`. Carries the fourth CodeQL alert on the new admin route.
- **#535** `559b54c` - row 12 (transition half), 232, 233.
- **#536** `ffab007b` - row 18, waiting on its two flows checks.
- **#537** `54732bd` (being re-pushed with two small fixes - do not measure at this sha) - rows 226, 227, 230 and the display fee literal. Rebased onto `ab4c8b9`.
- **#538** `fix/seller-payments-server-total` - row 16.
- **#539** `fix/seller-payments-cod-label` - row 17.
- **#540** `fix/remove-verification-demo` - row 104.
- **#541** `feat/chat-bus-presence` - row 152.

### #537, in flight

Rebased onto `ab4c8b9` (over #532 and #534; neither touches these files). Four commits, one per item:

- **226** - a session that is gone was answered as retryable, and the retry said "Payment Failed". `redis.expire` answers 0 for a missing key without throwing, so a session that vanished between the read and the slide came back as `not-held`, the page offered "Try again", and the re-run fell through to the payment-failure screen. The three outcomes are separate now: `expired` and `session-gone` are terminal 404s with `code: "checkout_session_gone"` and one start-again sentence; `not-held` stays the retryable 503. The page handles that code on both the verify call and the intent call and renders a "This checkout has closed" screen with a way back, never the payment-failure branch, and cash on delivery is not offered on a session that cannot take it.
- **The slide's try-ordering (row 230)** - the per-user pointer's `EXPIRE` moved into its own try, so a pointer failure no longer aborts the slide after the session's TTL was already extended. Proved by a mocked rejection, which is the only honest way to produce that ordering in a unit test.
- **The display fee literal** - `packages/utils/platform-fee.ts` now holds `PLATFORM_FEE_RATE` and the floor-in-minor-units rounding; the charge and all three UI cells use it, and the literal is gone. No test claims a behaviour change, because for every two-decimal total from 0.01 to 50,000 EGP the old and new expressions agree; the helper's properties are what is tested.
- **227** - the session write's `SET... XX` answer is now read and logged when falsy, with the write and the buyer's client secret unchanged.
- **The one false positive the new terminal code can produce, which belongs in the PR body and is why it is not a row here:** a failover or a replica read between the `get` and the `expire` makes a live session read as gone. The buyer gets a terminal start-again, the orders stay `pending_payment` and the lifecycle sweep recovers them, so the cost is a second session rather than money.

## Row 234, and what #543 does and does not close (2026-12-06 11:40)

#543 fixes **five** of the eight writes that move an order without naming the reconciliation stamp. Three remain: the two replaced-session claims in `payment.ts:671` and `:1184`, now **row 242**, and whatever the scope folds in next. Two of the five folded in beyond the original four are worth naming in 234's entry rather than as rows: the replaced-session branch of the succeeded handler (`orders.ts:475-484`), which the scope could not prove reachable and carries as a guard; and the sentence added to `cleanupAbandonedOrders` saying its protection is the per-user pointer rather than the stamp. **234 stays open.**

## Branch hygiene (checked 2026-12-06 10:42 at `ce03604`)

- **#515** (branch `agents/webhook-rate-limit`, head `fba2547c`) - **nothing master lacks, branch deletable.** Its four commits show as unlanded only because the first was squash-merged (`0888671`). Reverse-applying the three follow-ups to a master worktree applies clean, and master already has the per-limiter `skipPaths` factory (`apps/api-gateway/src/rate-limiters.ts:16,50`), `HEALTH_PATHS` (`main.ts:157`), and the "backstop, not the control" comment (`main.ts:135`).
- **#519** (branch `row193-replacement-intent`, head `d6bcfc14`) - **nothing master lacks, branch deletable.** The three follow-ups landed inside #526's squash in a newer form: master's `payment.ts` has `sendAlreadyPaid`/`sendPaymentProcessing`/`sendCheckoutClosed`, `payment_already_succeeded`, `checkout_closed`, and the re-read `liveForExisting` guard (`:575-586`); the checkout page has `cardUnavailableReason`/`checkoutClosed` and the order redirect (`:26-91`); `tests/unit/checkout-card-error-message.spec.tsx` is in master with 242 more lines than the branch's copy. The only branch-only lines are older versions of the same code (`KEEPTTL` where master writes `EX`/`XX`, a `0.1` fee literal where master reads `PLATFORM_FEE_RATE`).
- **#536** (head `ffab007b`) - open, claims row 18, waiting on its two flows checks rather than a review. See row 18 above.
- **#530** (head `f962c9df`) - open and **cites no row number**: "only record a refund as refunded once the provider has paid it out". Adds `utils/processRefund.ts` (119 lines), changes `orders.ts`, `order-lifecycle.job.ts` and five spec files. Needs an owner and a row.

## Tooling and typecheck (hygiene)

- **229** (108+) - The local typecheck and the CI typecheck are not equivalent, demonstrated twice on #533: a missing named export passed a local `tsc`, and CI then caught `items` missing from an inferred order type
 - where: `apps/order-service/tsconfig.json` is a solution file (`"files": []`, `"include": []`, one reference to `tsconfig.app.json`), so `tsc -p` it compiles nothing and exits 0; the checking config is `tsconfig.app.json`, which CI runs as `tsc -p "$dir/tsconfig.app.json" --noEmit --listFiles` (`ci.yml:99-105`) with vacuity guards at `:111-124` (source files present, Prisma client present). Same class as row 173
 - fix: **Do not fix before answering which command the scope ran locally** - the solution file, a bare `tsc`, or an editor check. Then: a script that runs the app config with `--noEmit`, or remove the misleading solution file so the obvious command fails loudly; an IDE answer means fixing the editor's project instead
 - owner: `hygiene`

## The blocks

### Block 1 - order-service orders.ts

**Dispatched at `f8c602c` to a new scope for rows 12, 18, 96 and 202 only.** Row 123 is excluded from that scope: it belongs to row 185 (the security scope's PR covers every admin-notification site in this file, including #522's new `findFirst` alert at `orders.ts:175`), so nobody double-writes it. #523 (row 194) and #526 are live.

- **12** (audit) - **CLOSED by #535, `62e556f` (2026-12-06)** - A seller can jump an order straight to Delivered with no proof, which for a card order ends the buyer's options **Caveat: transition half only - the proof half is still open.**
 - **TAKEN: #535, head `b0568299`** (the transition half; the proof half is still open)
 - where: `orders.ts:1664 (allowedStatuses at:1682-1689 accepts Delivered with no transition check)`
 - fix: Add a transition table so delivery moves one step at a time and Delivered needs a shipment reference
 - owner: `code`

- **18** (audit) - **CLOSED by #536, `74c6abb6` (2026-12-06)** - A duplicate or late card payment ends in an admin notification and a 24h Redis key that nothing re-checks
 - **TAKEN: #536, head `ffab007b` (waiting on its two flows checks, not on a review)**, branch `agents/reconciliation-sweep` - one commit on `ce03604`, no conflicts. Adds a Redis-backed reconciliation queue with no TTL, an hourly sweep that re-reads each intent at Stripe and escalates to every admin, and 14 specs. Matches the row: the two money-with-nothing-attached branches now also write a durable record
 - where: `orders.ts:205 and:277 (needs-reconciliation EX 86400)`
 - fix: A sweeper that re-checks expired reconciliation keys and escalates
 - owner: `code`

- **96** (audit) - **CLOSED by #532, `d58ca0b` (2026-12-06)** - the coupon read selects its three rendered fields; the order spread and the address read in the same handler stay open as 231. The buyer order detail returns the whole coupon row, including usedCount, maxUses and sellerId
 - **CLOSED by #532, `d58ca0b` (2026-12-06)** - `getOrderDetails` now selects `public_name`, `discountType`, `discountValue` and nothing else (`orders.ts:1758`), with `tests/unit/order-detail-coupon-fields.spec.ts` pinning the query shape and the wire object. **Half of that handler only:** the order spread and the unselected address read in the same response are still live as **row 231** - keep them in this block and do not read 96's closure as the handler being select-shaped
 - where: `orders.ts:1624-1655 (discount_codes.findUnique with no select, returned as couponCode)` - measured before the fix
 - fix: Select only the fields the page renders
 - owner: `code`

- **123** (108+) - The new-order admin alert goes to one arbitrary admin and names the buyer as its creator
 - where: `orders.ts:2244 (users.findFirst({ where: { role: "admin" } }))`
 - fix: Fan out to every admin (see row 186 for the inbox that needs it first)
 - owner: row 185 (the security scope), **not** this block's scope

- **231** (108+) - `getOrderDetails` hands the buyer their whole order row and address row, staff-written refund and reconciliation notes included
 - **CLOSED at `424d300e`** - the per-audience order view landed: `getOrderDetails` selects through `orderDetailSelect(audience)` (`apps/order-service/src/controllers/order/orders.ts:1969`) and the address through `ORDER_ADDRESS_VIEW`, so the buyer no longer receives the staff-written refund and reconciliation notes or the whole address row. Closing commit not pinned; the fix is the one the row named.
 - where: `orders.ts:1720-1726` (order read with no `select`), `:1749` (whole address row), response spread at `:1783-1788`; same spread at `:2427`, `:2476`, `:2658`. The coupon read beside them at `:1751-1759` **is** now selected - row 96, closed by #532 - which is the proof that fixing one of the three over-returns leaves these two Buyer reaches it at `:1739-1742`. Leaks `paymentIntentId`, `sessionId`, `refundNote`, `reconciliationReason`, `deliveryDisputeNote`, `refundOwedMinor`, `needsReconciliationAt`, `isDeleted` and more
 - fix: One shared order projection, chosen per audience, applied to all four handlers - not four patches. **Not covered by row 96:** 96 is the coupon row on this endpoint, this is the order row, the address row and the other three handlers
 - owner: `code` - **security**, and it belongs with 96 in this block so one select pass fixes both
- **237** (108+) - **HALF-CLOSED by #542, `322d88ec` (2026-12-06)** - Three services parse cookies at app level with no CSRF control, and `isAuthenticated` accepts the token from those cookies **Caveat: the cart read no longer changes state and SameSite=none now requires CORS_ORIGINS.**
 - where: `cookieParser()` at `apps/auth-service/src/main.ts:40`, `apps/product-service/src/main.ts:43`, `apps/seller-service/src/main.ts:35`, each beside `cors({credentials:true})`; `packages/middleware/isAuthenticated.ts:45-49` builds candidates from `req.cookies[ACCESS_TOKEN_COOKIE_NAMES[i]]` as well as the bearer header
 - controls that exist: `SameSite=Lax` by default (`packages/libs/auth/cookie-options.ts:7-11`, overridable to `none`), and the gateway's Origin backstop (`apps/api-gateway/src/main.ts:103-118`) which only covers traffic through the gateway. `DEPLOY.md:29` says only the gateway may be published - a deployment rule the code does not enforce
 - check in order: (a) any state-changing GET in the three services (Lax does not cover a top-level GET navigation); (b) whether `COOKIE_SAME_SITE` is ever `none` (`cookieSameSiteProblem`, `cookie-options.ts:30-40`); (c) if either fails, a CSRF control in the service
 - owner: `code` - **security, no owner yet**. A question plus the compensating controls, not yet a defect claim. A bearer-token request is not CSRF-vulnerable; a cookie session is

- **233** (108+) - **CLOSED by #535, `62e556f` (2026-12-06)** - A `deliveryStatus` outside the five rungs makes #535's transition guard refuse with "this order is undefined, so the next step is Ordered"
 - where: `prisma/schema.prisma:449` (`deliveryStatus String?`, no enum); on `pr535` the guard does `statusOrder.indexOf(...)` at `orders.ts:1902-1904`, giving -1 for an off-ladder value, so only `Ordered` is accepted and the message reads `statusOrder[-1]` = undefined (`:1918-1923`). No case in `tests/unit/update-delivery-status.spec.ts` drives an off-ladder value
 - fix: Treat an unrecognised value as its own refusal rather than indexing -1. **Being asked for in #535, so it is a review note on that PR, not a later row**
 - owner: `code`, low - **FIXED ON #535'S BRANCH, not merged.** Head `b0568299`: `currentStep`/`nextStep` with the -1 case handled (`orders.ts:1910-1912`), the refusal names the value it read (`:1916`, `:1929`), and two specs drive it with `Returned` (`update-delivery-status.spec.ts:251-268`). Only the merge is left

- **236** (108+) - **CLOSED by #530, `1f403f83` (2026-12-06)** - `refundStateAtProvider` replaces the boolean; the queue 409s on `inflight` and the cancel recovery reports refunded only on `succeeded`. The admin refund queue equates a live refund with a settled one
 - where: at `d58ca0b`, `orders.ts:2774` asks `refundAlreadyIssued({...},{repair:false})`, which is true for `succeeded`, `pending` **or** `requires_action` (`processRefund.ts:56-59`); on true it writes `refundStatus: "refunded"` (the `updateMany` just below) and `:2811` answers `settled: true`. Second instance: the cancel recovery at `:3291` (call at `:3281`) turns the same live-but-unpaid answer into `refunded: true`
 - why now: #530's state machine keeps an inflight refund `pending` and flips it to `manual` after a day, and manual is exactly what this queue invites a person to settle
 - owner: `code` - money-path, **IN FLIGHT on #530, head `f962c9df`**: `refundStateAtProvider` returns `succeeded`/`inflight`/`none`/`unknown`, the queue 409s on `inflight` (`:2781-2828` on the branch) and the cancel recovery only reports refunded on `succeeded` (`:3313-3330`). The PR also carries the sweep work underneath it. Verify both instances at the merged head

- **234** (108+) - **CLOSED by #543 `7e0de957`, with the claim-arm coverage added in #573 `3404445e` (2026-12-06).** The reconciliation stamp is not a lock: the lost-webhook sweep cancels and refunds the order a person decided to re-source
 - closed whole: the sweep's page filter carries `AND: [notAwaitingReconciliation()]` (`order-lifecycle.job.ts:473`), the lost-webhook claim carries it (`:335`), the sighting write carries it (`:324`), and #573 adds the test for a stamp that lands between the page read and the claim. The write half is 242, closed separately.
 - where: `order-lifecycle.job.ts:436-440` pages `{ status: 'abandoned', paymentIntentId: { not: null } }` with no stamp exclusion; on `succeeded` it calls `queueLostWebhookRefund` (`:452-454`), which stamps `paidIntentSeenAt` (`:292-298`) and after 60 minutes (`:266`, `:300`) claims the order **on status alone** (`:302-310`), cancelling it and queueing the refund over a person's decision
 - fix: The sweep must skip stamped orders - the `needsReconciliationAt` unset arm on the page filter at `:436-440` **and** on the claim at `:302-310`, so a stamp landing mid-grace still wins. That makes the stamp mean "a person is deciding, nothing automatic touches it" on both paths
 - owner: `code` - money-path, **sequenced behind #529**, whose scope is in `order-lifecycle.job.ts` now

- **235** (108+) - **CLOSED by #548, `c996b389` (2026-12-06)** - the claim carries its start time (`claimValueFor(Date.now())`, `CLAIM_TTL_SECONDS` at `orders.ts:199`, `:277`), a stale claim answers 500 (`:302`, `:474`, `:735`, `:1424`) and a live one is still acked, with `tests/unit/stripe-webhook-claim.spec.ts`. A claim that cannot be released turns Stripe's retry into a silent ack
 - where: on `pr534` (`9d0cc0fd`) the claim is `redis.set(eventKey,"processing","EX",60,"NX")` (`orders.ts:232`) and a taken claim answers 200 (`:233-234`); the catch releases it best-effort and only logs a failed `del` (`:1500-1506`) before the 500. Redis down at the failing read **and** at the release leaves the claim up to 60s; the retry gets null and is acked
 - fix: the duplicate path must tell a live concurrent attempt from a dead claim - carry the attempt's start time in the claim and answer 500 only when the claim is older than the handler's bound. **A naive 500-for-processing retries every legitimate concurrent duplicate** and can double-process where the `processed` write also failed
 - second release site, added by #534: the canceled-intent branch deletes the claim before answering 500 when the session cannot be read (`orders.ts:1308-1310`) - right shape, same dependency on the delete succeeding
 - owner: `code` - money-path, **#534 merged, dispatchable now**

- **202** (108+) - **CLOSED by #534, `ab4c8b9` (2026-12-06)** - The canceled-intent skip branch cannot tell a Redis failure from a missing session, so a transient error acks the event and leaves the orders for the sweep
 - where: `orders.ts:1147-1175 (catch leaves sessionKnown false; branch at:1162 acks)`
 - fix: Distinguish the error from the absence: ack only the absence, let the error retry or surface
 - owner: `code`
 - **closed at master:** `sessionUnreadable` set in the catch (`orders.ts:1287`, `:1296`), that case releases the claim (`:1308`) and answers `500 {received:false}` (`:1310`); a genuine absence still acks and marks processed (`:1313-1325`). Two specs: a throwing read and an unparseable stored session



### Block 2 - order-service payment.ts

#526 merged (`ce03604`) and closed 19, 28 and 200 here; 15 is half-closed (the rate is named once, the ledger half is open by design). What is left is the three rows that PR made live and visible, all taken by the same scope as one follow-up PR.
- **242** (108+) - **CLOSED by #559 `43bb4b76` (replaced arm) and #549 `28515e19` (sweep arm); measured by the payment scope at `f553dea7` (2026-12-06).** The two replaced-session claims in `createPaymentSession` move a stamped order with no stamp arm, so the units can be released twice
 - closed, and the row's own line numbers were stale: the scope's measurement is that `payment.ts` has exactly two writes of `status: abandoned` on this path, at `:807`/`:825` and `:1350`/`:1368`, and both carry `AND: [unset("needsReconciliationAt")]`. My `:671`/`:1184` were read before #559 rewrote the file in place. Nothing left to dispatch.
 - where: `apps/order-service/src/controllers/order/payment.ts:671` and `:1184` claim `{id, status: "pending_payment"}` and then write `abandoned` plus `releaseReservation`, with no `needsReconciliationAt` arm. A stamped order can be `pending_payment`, so both can move one; the harm is a second release of a reservation whose units were already returned
 - fix: The same unset-stamp arm #543 is adding to the other five writes. **In flight on the payment scope after #537 merges**
 - owner: `code` - money-path
- **282** (108+) - The unstored-session path stamps `recoveryEmailSentAt` on every `pending_payment` order of the session with no stamp arm **CLOSED by #566, `f553dea7`** - the write now carries `AND: [unset("needsReconciliationAt")]` (`payment.ts:1204-1210`) with a spec in `create-payment-session.spec.ts`; the commit calls it a guard for an unreachable state, which is how the row was filed.
 - where: `apps/order-service/src/controllers/order/payment.ts:1171-1174` - `updateMany` over `{ sessionId, status: "pending_payment" }`, data `{ recoveryEmailSentAt, updatedAt }`, no `needsReconciliationAt` arm, while its three siblings in the same file carry one (`:795-800`, `:807`, `:1325-1329`)
 - harm: a stamped order can still read `pending_payment`; the sweep already took its units back and a person is handling it, and this stamp suppresses the buyer's recovery email for it. The status is left alone on purpose (`:1164-1169`), so the stamp is the whole cost - not money, not a second release
 - fix: `AND: [unset("needsReconciliationAt")]`, as at `:799`
 - test: a unit case on this path with a mocked `prisma.orders.updateMany` asserting the compiled where carries the arm (the #549 pattern); fails on master, passes after
 - owner: `code` - guard/consistency, **in flight on the payment scope by the instruction; do not dispatch**

- **240** (108+) - **CLOSED by #546, `ca8ec104` (2026-12-06)** - The unresolved-intent digest names soft-deleted order ids, and an admin cannot open one
 - closed: the digest now counts and marks a soft-deleted order instead of naming a bare id (`SOFT_DELETED_ORDER_MARKER`, `lifecycle-alerts.ts:56`, with the marker's limits stated at `:37-49`). Row 240a, the comment scoping, is #545 `fa238df9`.
- **243** (108+) - **CLOSED WHOLE - #555 `ad080a1f` asserted the shape, #579 `8b698367` (2026-12-06) closed the substance** - The pointer clear in the replaced-session path is unexercised, and the second-pass write cannot say it skipped an order
 - #555 was a shape assertion only: `tests/unit/cleanup-abandoned-callers.spec.ts` asserts the stamp guard is a named helper, that the pointer is dropped at least once so the assertion is not vacuous, and that every write clearing the pointer carries the guard in any file - it did not reproduce the masking the row described
 - **#579 `8b698367` is the closer:** two cases in `tests/unit/create-payment-session.spec.ts` pin both arms of the pointer clear - the pointer still naming the replaced session is cleared, and one a second tab took mid-request is left alone - so deleting the delete or dropping its condition now fails the suite. The silent claim-loop skip logs the session and the order it left alone
 - **and it fixed a defect inside the same path that the row did not name:** the fallback release ran whenever `releasedLines === 0`, and for a session with no reservation rows it lands on the product aggregate behind a `reservedStock >= quantity` guard - which, after the sweep returned the session's units, is only still satisfied because another buyer is holding the product, so the release took their units. It now runs only when the replaced session had no pending order at all, and the withheld release is logged
- **246** (108+) - A CodeQL alert on a route tracks whether the registration line is in the diff, not whether the limiter exists, so "CodeQL green" is not evidence a route is limited
 - where: #550 is a pure move (`controllers/seller-payments.ts` into `controllers/order/`, re-exported from the barrel), so the registration line left the diff and `js/missing-rate-limiting` went green on the same route that was red on #538 at three heads where the line was added or edited
 - harm: every "CodeQL green" quoted as evidence that a route is limited is weaker than it reads, and a merged tree can carry alerts nobody dismissed. The code is probably fine - #537 and #538 both merged with the rule red and both with tests that prove the limiter - so the broken thing is the signal
 - fix: for a route that touched a limiter, ask whether the alert is open on master, not whether the PR was green; and the durable half, a rule in the route-guard checker that a registration line whose handler exists has a limiter, so the answer stops depending on CodeQL's diff view
 - owner: `code` / hygiene, **unowned** - the checker half belongs with the security scope's checker work
- **247** (108+) - Four relation predicates on the seller's `isDeleted` use the bare form, so a legacy seller row without the field hides their catalogue and blocks the purge
 - premise corrected: `products.isDeleted` and `shops.isDeleted` are **not** the risk - every filter on them uses the two-arm form (`shop-visibility.ts:37-41`, `withProductNotDeleted` at `listings.ts:224/237/321/334/417`, `home.ts:312+`) and every branch treats absent as live, so a backfill there would change nothing
 - the real sites: `sellers.isDeleted` is required in the schema but filtered bare at `home.ts:36`, `listings.ts:547`, `shop.ts:253`, `shop-deletion.job.ts:34` - a legacy seller row hides their products, 404s the storefront and never gets purged. `shop-visibility.ts:21` already does it right through `notDeleted()`
 - fix: Make the four predicates agree with the one that is correct, not a backfill
 - unknown and stated as unknown: whether any seller document lacks the field. Nothing in the tree writes one, three comments assert such rows exist, and the count is one dry run of the backfill away - nobody here can run it
 - owner: `code` - **dispatched**; measured by the lifecycle scope at `322d88e`, four sites re-read here at `634236cd`

 - **VOID 2026-12-06 16:29 - the database starts empty by decision (Zeyad: "هيبقا نضيف من الاول"); nothing to backfill. The class is row 346.**
- **248** (108+) - **CLOSED as a note (2026-12-06 13:52)** - The guard and the spend disagree when a session holds more than the order needs
 - where: `shortfallsAtClear` passes on `held >= needed` (`reconciliation-stock.ts:50`) and the response says the units came from available stock (`reconciliation.ts:226`), but `commitReservation` converts the whole reservation row (`stock-reservation.ts:312-324`) and the caller then skips the take - so units beyond what the order needed leave `reservedStock` into `totalSales`
 - harm: none reachable. A genuinely stranded order has `held` 0 because the sweep released the hold, and a partial hold is refused, so no sequence reaches the disagreement. Recorded as a note on the model, not as a finding - no fix proposed, and no test can be written for a state that cannot be reached
- **260** (108+) - Seller dashboard "Top Selling Products" card prints a Total Revenue and Units Sold that are the sum of only the five products the endpoint returns.
 - **CLOSED by #564** - the server sends the shop total (`data?.totalRevenue`, `TopSellingProducts.tsx:106`, rendered at `:137-141`) and the five-row slice is labelled "Top 5 Products" (`:158`), so the sum is no longer presented as a total.
 - where: seller-ui `TopSellingProducts.tsx:102-111` reduces the returned page; server slice at seller-service `dashboardData.ts:585-588`. A seller with 40 products reads a fraction of their revenue under a card that says Total.
 - fix: Sum over all the seller's products, or label the card "top 5" and stop calling the sum a total.
 - owner: `code`

- **261** (108+) - Seller Performance Overview: all six trend percentages are literals labelled "vs last month" / "vs yesterday".
 - **CLOSED by #575** - `MetricsOverview.tsx` carries no `trend` badge at all at `424d300e` (grep for `trend:` in that file returns nothing); the six literals are gone.
 - where: seller-ui `MetricsOverview.tsx:55-59`, `:66-70`, `:77-81`, `:88-92`, `:99-103`, `:112-116` - 12.5, 8.2, -2.1, 15.3, 2.1, 0.2.
 - fix: Compute them from two windows, or drop the comparison label.
 - owner: `code`

- **262** (108+) - Admin Key Metrics: the same literals plus a hardcoded "Health Score 98.5%".
 - **CLOSED by #575** - same file, same commit: the literals and the hardcoded "Health Score 98.5%" are gone with the badges.
 - where: admin-ui `MetricsOverview.tsx:56-60`, `:67-71`, `:78-82`, `:89-93`, `:100-104`, `:107-116`.
 - fix: Same as 261, and either compute the health score or remove the number.
 - owner: `code`

- **263** (108+) - Admin "System Uptime 100% - Last 30 days" is one ping at request time, so it is only ever 0 or 100.
 - **CLOSED by #586** - the card is now "Database" with `databaseValue(stats)` and `databaseCheckedLabel(stats?.checkedAt)` (`MetricsOverview.tsx:104-107`), fed by `databaseReachable`/`databaseLatencyMs`/`checkedAt` (`dashboardData.ts:181-189`). The 30-day claim is gone. `uptime`/`apiLatency` survive only as deprecated fields kept one release for older admin-ui builds (comment at `:186-190`) - not a new row.
 - where: admin-ui `MetricsOverview.tsx:84-86` (value `${stats?.uptime || 0}%`, description "Last 30 days"); admin-service `utils/dashboardData.ts:181` - `uptime: dbLatency === null ? 0: 100`, with the code's own comment at `:179-180` saying it is "measured now, not a long-term figure". `dbLatency` is one `$runCommandRaw({ping:1})` round trip (`pingDatabase`, `:128-131`, called at `:174`)
 - harm: the card states a percentage of a month that was never measured - 100 when one ping answered, 0 when it did not - under a "Last 30 days" label and a literal trend badge ("0.1 vs last month", `MetricsOverview.tsx:88-92`, which is row 262's territory and still on master)
 - fix: A recorded uptime series, or a label that says "reachable now" and drops the 30-day claim and the trend badge.
 - **same job as 264** - one scope, one PR, both cells. Found independently by the UI review judging #575; the review's "the badge was removed" is true of that branch, not of master at `4ec3a2ce`
 - owner: `code` - **the hygiene scope, after 291** (dispatched 2026-12-06 13:49)

- **264** (108+) - Admin "API Latency - Average response" is the same single sample, and a failed ping reports 0ms.
 - **CLOSED by #586** - the "Average response" card is gone; the latency is reported as the measured round trip with the time it was taken (`databaseCheckedLabel(stats?.checkedAt)`), not as an average.
 - where: admin-service `utils/dashboardData.ts:182` - `apiLatency: dbLatency ?? 0`, where `dbLatency` is one `$runCommandRaw({ping:1})` round trip (`pingDatabase`, `:128-131`); rendered as `${stats?.apiLatency || 0}ms` under the description "Average response" (`MetricsOverview.tsx:94-98`)
 - harm: one database round trip is labelled an average, and a failed ping renders as 0ms - the best possible latency for the worst possible state
 - fix: Report null as unknown, and average over a window rather than one call.
 - **same job as 263** - one scope, one PR, both cells
 - owner: `code` - **the hygiene scope, after 291** (dispatched 2026-12-06 13:49)

- **265** (108+) - Seller "Revenue Trends" shows 30 days of data under a "Last 6 months" label.
 - where: seller-ui `RevenueChart.tsx:16` and `:69`; the hook's default at `useDashboardData.ts:96-100`.
 - fix: Make the window and the label agree.
 - owner: `code`

- **266** (108+) - Seller "Customer Orders Distribution" sums a country-filtered subset and labels it "Global order activity" - any country that is not an exact key of the coordinate table vanishes from the total.
 - **CLOSED by #628 `e8eb3b26`** (merge pass 17:42; evidence in the rows file)
 - where: seller-ui `OrderActivity.tsx:133-142`; server shaping at seller-service `dashboardData.ts:341-364`.
 - fix: Sum from the same source the label claims, and count the rows the map cannot place.
 - owner: `code`

- **267** (108+) - Admin Users header "X of Y users": the numerator filters one page in the browser, the denominator is the server's unfiltered user total and excludes sellers while the list includes them.
 - where: admin-ui `users/page.tsx:534` against `:221-224` and `:237-246`.
 - fix: Count the same set on the server for both numbers.
 - owner: `code`

- **268** (108+) - Admin Sellers header "N sellers" is the first page of 20, and the server's `totalSellers` is dropped.
 - where: admin-ui `withdraw/page.tsx:216`; admin-service `sellers.ts:16-18`, `:46-57`.
 - fix: Print the server total the response already carries.
 - owner: `code`

- **269** (108+) - **CLOSED by #556, `2888ff97` (2026-12-06)** - The admin payments table re-implemented the cash test with a regex that did not match the server's, so an order whose method reads "Cash-on-Delivery" showed an admin fee and a reduced seller share while the seller's page said "None (cash)"
 - closed: the page imports `isCashOnDelivery` from `@packages/utils/payment-method` (`payments/page.tsx:14`) and uses it at the fee site (`:290`), so there is one predicate rather than a second regex.
 - where: admin-ui `payments/page.tsx:289-295` (`/cash on delivery|cod/i`) against order-service `utils/payment-method.ts:6-9` (`/cash[\s_-]*on[\s_-]*delivery|\bcod\b/i`) - the hyphenated label matches the server and not the client.
 - fix: Use the server's answer (or its exported predicate) rather than a second regex.
 - owner: `code`

- **270** (108+) - **Open question, not a fix:** refunded orders keep status "Paid" because there is no refunded order state, so every figure computed as a sum over Paid orders includes refunded money.
 - **CLOSED by #607 `066b4168` + #623 `f602b357` (figures; 284 and 293 stay open)** (merge pass 17:10; evidence in the rows file)
 - **DECIDED in review 2026-12-06 14:41: a revenue figure must not include refunded money, and every figure's label must say what it sums.** 284 and 293 ride along as the label half of the same change. Not yet dispatched - the maintainer asked for the owner and the file list first; the recommendation is the orders scope, sequenced after 242 and 305. **The affected money sums, verified at `8b698367`:** the seller KPI `totalRevenue` (`apps/seller-service/src/utils/dashboardData.ts:216-218`, read at `:247`); the seller revenue chart (`:133-139`, findMany + reduce); the top-selling card's revenue (`:588-594`, price x quantity, the figure 284 and 293 are about); the admin monthly revenue chart (`apps/admin-service/src/utils/dashboardData.ts:38-47`); the admin user panel's Total Spent (`apps/admin-service/src/controllers/admin/users.ts:326-344`); the admin seller detail's `totalShopSales` (`apps/admin-service/src/controllers/admin/sellers.ts:371-377`, which does not even use `saleOrderWhere`); the 30-day analytics `revenueEarned`/`revenueLost` (`apps/order-service/src/controllers/order/analytics.ts:171-182`); and the storefront's top-shop ranking (`apps/product-service/src/controllers/product/home.ts:20-32`, a `_sum` used for ordering, not for a displayed figure - decide separately). Counts are not money and stay as they are: seller orders today (`dashboardData.ts:207-213`, `:227`), admin orders today (`admin-service dashboardData.ts:168-174`), the funnel's paid count (`analytics.ts:151-170`), the storefront's weekly units (`home.ts:201-208`). **Filter, not a status change.** A refund never moves `status` off `Paid`; `refundStatus` and `refundedMinor` already record it (`prisma/schema.prisma:474-517`, written through `apps/order-service/src/utils/order-refund-record.ts:28-31` for a full refund and the compare-and-set increment at `:97-108` for a partial). Changing the status instead would break the cancel guard, the refund reconciliation job that finds orders by status, the case-decision cap that reads `total - refundedMinor`, the admin order list filter, every count above, and the standing-reviews predicate - each asks whether money arrived, not whether it is still here. **The one cost to name before dispatch:** a filter on `refundStatus: { not: "refunded" }` catches full refunds only. A partial refund leaves `refundedMinor > 0` under a non-refunded status, so a truthful net needs `total - refundedMinor`, which Prisma `_sum` cannot do per row - the two `_sum` aggregates (seller KPI, top-shop ranking) would have to become findMany + reduce like the charts, or a raw pipeline. And `saleOrderWhere` itself must not change: counts and the funnel read it.
 - where: Touches every Paid-sum: the seller payments summary, the admin revenue figures, and the dashboard totals. Whether that is gross-by-design or a defect is the user's call.
 - fix: No fix proposed until the user decides gross versus net.
 - owner: `code`

 - where: `shortfallsAtClear` passes on `held >= needed` (`reconciliation-stock.ts:50`), the response says the units came from available stock (`reconciliation.ts:226`), but `commitReservation` converts the whole row (`stock-reservation.ts:312-324`) and the caller skips the take, so surplus units move from `reservedStock` to `totalSales`
 - status: not reachable - a stranded order has held 0 and a partial hold is refused. A model disagreement, not a finding
 - owner: `code`, low

 - where: optional booleans in `prisma/schema.prisma` - `shopReviws.hidden:78`, `shops.isDeleted:128`, `products.isDeleted:325`, `products.personalizationEnabled:330`, `products.personalizationRequired:332`, `productReviews.hidden:368`, plus required-with-default `users.isDeleted/isBlocked:54-55` and `orders.isDeleted:472`. Backfill covers only `productReviews.hidden`, `shopReviws.hidden`, `discount_codes.usedCount` and (since #546) `orders.isDeleted`
 - the live ones: `shops.isDeleted` and `products.isDeleted` are filtered in reads - `sellers: { is: { isVerified: true, isBlocked: false, isDeleted: false } }` at `product-service home.ts:36` and `listings.ts:547` - and `cart-prune.ts:10` documents the failure mode: a predicate on a field never written matches nothing, so a legacy seller's products vanish from the catalogue
 - fix: Add `shops.isDeleted` and `products.isDeleted` to the backfill targets; check `users.isDeleted`/`isBlocked` too, which `isActiveAdmin` already works around in code rather than in data
 - owner: `code` - data correctness. **A scope is measuring it (assigned 2026-12-06):** can a products or shops document with isDeleted absent exist at all, what does each read site do, is the cart-prune comment true. Do not close it on the sweep alone

 - where: #550 moves `controllers/seller-payments.ts` into `controllers/order/` and `js/missing-rate-limiting` goes green on it, while the same rule on the same route was red on #538 at three heads where the line was added or edited. Nothing about the limiter changed
 - consequence: "CodeQL green" is not evidence a route is limited; a merged tree can carry undismissed alerts. Ask whether the alert is open on master, not whether the PR was green
 - owner: `code` - process/tooling

 - **ASSIGNED 2026-12-06 16:07 to the payment.ts scope, after 324; 284 and 293 ride along**
- **245** (108+) - The digest comment says the backfill reaches every legacy row; the merged filter deliberately skips one
 - **CLOSED by #578 `7a96ede3` (2026-12-06), comment correction only** - both comments now say the backfill sets the default only where `deletedAt` is null, and that a row carrying `deletedAt` while lacking `isDeleted` is skipped on purpose and keeps both problems (`lifecycle-alert-filters.ts:50-57`, `lifecycle-alerts.ts:48-58`). No behaviour changed; 247's harm and 276 stay open on the same unrun backfill.
 - **#578 closes this as a comment correction, not a code fix** - it is with the verification pass and clear; when it merges the row closes on the wording only, and 247's harm stays open on the same backfill
 - where: `lifecycle-alerts.ts:50-53` vs `scripts/backfill-legacy-defaults.mjs:38-44` - a row with `deletedAt` set and `isDeleted` absent is skipped on purpose, so the digest comment is no longer exact. The script's comment is right
 - also: `backfill-legacy-defaults.spec.ts` asserts the script's source text with `toContain`, so it pins the edit and does not run the filter
 - owner: `code`, low

 - where: on `pr543` (`c8a9d90`) the close carries `AND: [unset("needsReconciliationAt")]` (`orders.ts:484-488`) and the pointer is cleared at `:747`; removing either alone, or both, leaves `replaced-session-refund.spec.ts` green because single arms in one path mask each other. Only `flagPaidOrdersWithoutStock` writes the stamp (`:153`), so the comment is right by construction, not by test
 - second half: the second-pass `updateMany` (`:476-494`) never reads `count`, so a skipped order leaves no log line
 - and the assertions that exist are `toEqual` on the `where` clause (`replaced-session-refund.spec.ts:158`, `:165`, `:207`) - they pin the arm's presence, not the outcome of a skipped write. A coverage gap, not a defect
 - owner: `code`, low. **Line numbers are on `pr543`; #543 is not merged.** It also carries the sweep-side arms, so 234 needs re-reading at its merge

 - where: `lifecycle-alert-filters.ts:30-44` - `unresolvedIntentAgeWhere` deliberately has no `isDeleted` predicate, which is right (a soft-deleted order with an unresolved intent is still a person's problem), but the digest lists ids and the orders list does not show a soft-deleted row
 - fix: Mark the deleted ones in the digest - one flag per id - so a report someone acts on does not send them hunting for an id they cannot open
 - owner: `code`, small; cosmetic-adjacent but it is the difference between a report that gets acted on and one that gets abandoned

- **241** (108+) - A card order written before `orders.isDeleted` existed is unreachable by `undeliveredCardWhere`, so the seller nudge misses it silently
 - where: `lifecycle-alert-filters.ts:49-59` - `isDeleted: false` is right for the delivery clock (a soft-deleted order is out of it), but a Prisma predicate on a required field cannot match a row written before the field existed (`isActiveAdmin` documents the same limit at `:9-24`), so those rows are missed
 - fix: A backfill over `orders`; `scripts/backfill-legacy-defaults.mjs` covers other collections only. **Until then the miss is silent** - nothing logs that a row was skipped
 - owner: `code`


 - **VOID 2026-12-06 16:29 - the database starts empty by decision (Zeyad: "هيبقا نضيف من الاول"); nothing to backfill. The class is row 346.**
- **226** (108+) - **CLOSED by #537, `f0446507` (2026-12-06)** - A checkout whose hold vanished without an error is classified like a Redis error, so the 503 invites a retry that cannot work
 - closed: the three outcomes are separate - `expired` and `session-gone` are terminal 404s with `code: "checkout_session_gone"` and one start-again sentence, `not-held` stays the retryable 503 - and the page renders a "This checkout has closed" screen instead of the payment-failure one. Full where/harm in the entry at the top of this file
- **238** (108+) - **CLOSED by #547, `6d04431e` (2026-12-06)** - A verify that returns 200 with a session missing `sellers` or `totalAmount` lands the buyer on "Payment Failed" when nothing was attempted
 - where: `payment.ts:1281-1284` returns the stored session with no shape check; `apps/user-ui/src/app/(routes)/checkout/page.tsx:60-64` throws on it, the throw hits the outer catch at `:102` (`error.response.data` is undefined, so `:109` does not match), and `:115` sets the generic error that renders "Payment Failed" with only Back to Cart (`:145-167`)
 - fix: Its own terminal state with a start-again sentence and a way back to the cart, reusing #537's `checkout_session_gone` shape. Same class as 226, one branch further in
 - owner: `code` (UX, user-ui). Lines are at `ab4c8b9` and move under #537

- **239** (108+) - **CLOSED by #547, `6d04431e` (2026-12-06)** - A 5xx from the verify or the intent call is shown as "Payment Failed", or as the literal words "Internal Server Error", with no retry
 - where: verify 5xx -> outer catch `:102-115` -> "Payment Failed" screen, Back to Cart only (`:145-167`); intent 5xx -> inner catch `:80-101` sets `cardUnavailableReason` from `refusal?.message`, which the middleware fills with `"Internal Server Error"` (`packages/error-handler/error-middleware.ts:37`), rendered verbatim at `:208`, with no retry because `cardNotHeld` is only set for the 503 `checkout_not_held` code (`:99`)
 - fix: A 5xx gets the retry control the `checkout_not_held` path already has (`:111`, `:209-213`, `retryCardPayment` `:125-131`) with a plain sentence; "Payment Failed" stays for a real payment failure
 - owner: `code` (UX, user-ui). Lines are at `ab4c8b9` and move under #537
 - where: `payment.ts:48-77` returns `reason: "not-held"` both for `held === 0` (`:62`, a session already gone) and for the thrown-error `catch` (`:72-75`); one refusal at `:82-96` answers 503 "try again in a moment" for both (callers `:215-217`, `:1269-1278`). The session lives only in Redis (`:202`), so the invited retry lands on the 404 at `:203-204`
 - fix: Classify `held === 0` as terminal with its own reason and a "start again" sentence (the `checkout_closed` and expired shapes already exist); keep the retryable 503 for the thrown error only. **Not the same defect as 28 and not closed by 28:** 28 was the slide swallowing its error so the buyer was never told; 28 now tells them and refuses, and this row is that the refusal conflates two cases, so the sentence 28 put on screen invites a retry that cannot work **Measured consequence of not fixing it:** the offered Retry (`checkout/page.tsx:99`, `:125-131`) re-runs the request, gets the 404, and the page renders "Payment Failed" (`:115`, `:145-157`) - the lie its own comment at `:105-108` forbids
 - owner: `code` - **TAKEN: the same scope as #526, own PR.** Low

- **230** (108+) - **CLOSED by #537, `f0446507` (2026-12-06)** - A refused slide can leave the Redis session outliving the DB hold the sweep reads
 - where: `payment.ts:48-77` puts the session EXPIRE (`:61`), the per-user pointer EXPIRE (`:66`) and the `checkoutExpiresAt` update (`:68-71`) in one `try`, so a throw on the pointer leaves the session TTL extended and the DB hold unmoved
 - fix: Move the `updateMany` above the pointer EXPIRE, or give the pointer its own `try`. No money moves and a retry repairs it, so low but real
 - owner: `code` - **TAKEN: the same scope as #526, own PR.** Low

- **15** (audit) - **HALF-CLOSED by #526 (`ce03604`) - the ledger half is still open.** The rate is no longer a literal in the logic: `PLATFORM_FEE_RATE = 0.1` is named at `payment.ts:32` and used at `:321`. What is open by design is the ledger - the comment at `:28-31` says it plainly: the fee is written only into the Stripe intent, so platform income can only be reconstructed from Stripe and an order does not carry the fee taken on it
 - where: `payment.ts:32` (the constant), `:321` (its only use); no fee field on the order
 - fix: Record the fee on the order, so an order carries what was taken on it. Rides with the payment.ts work, not its own PR
 - owner: `code`

- **227** (108+) - **CLOSED by #537, `f0446507` (2026-12-06)** - The session write after the Stripe call no-ops silently when the key vanished between the slide and the write
 - where: `payment.ts:464` sets the session with `"EX", window.seconds, "XX"`, which fails by doing nothing - no error, no log - and the code then stamps `paymentIntentId` on the session's pending orders and returns the `clientSecret`
 - fix: Read the SET result (or `exists` the key) and log when the write did not land, at minimum; refusing the payment is the stronger option. Money can still be matched through the orders, which is why this is low rather than money-lost
 - owner: `code` - **TAKEN: the same scope as #526, own PR.** Low

### Block 3 - lifecycle jobs

All three rows are the lifecycle scope's: 184 and 13 in order-lifecycle.job.ts, plus 14 - the notifications job, the cart's free-shipping banner and the Shipping totals line. They own those hunks and may edit them; every other developer stays out of them. 199 touches the same files and is a design row, so it must not start before 184 lands.

- **184** (108+) - **CLOSED by #529, `5bf8494` (2026-12-06)** - An abandoned order whose intent the sweep can never settle is never cleaned up, so the collection grows by exactly the rows nobody can resolve
 - where: `order-lifecycle.job.ts:1149-1182 (guard AND: [unset("paymentIntentId")] at:1170, comment names this row at:1165-1168)`
 - fix: An age-based escape with an admin alert, not a looser delete
 - owner: `code`

- **13** (audit) - **CLOSED by #529, `5bf8494` (2026-12-06)** - A paid order can sit undelivered forever: the only delivery clock is the COD auto-confirm
 - where: `order-lifecycle.job.ts:656 (candidate query filtered to paymentMethod: 'Cash on Delivery')`
 - fix: A delivery clock for card orders too, with escalation
 - owner: `code`

- **222** (108+) - The card-delivery reminder nags a seller once a day, forever, with no exit
 - **CLOSED by #616 `58a9c2ff`** (merge pass 17:10; evidence in the rows file)
 - where: **on #529's branch, not master** (`pr529`, `c94c20d`): `order-lifecycle.job.ts:1415` hourly `cardDeliveryJob` -> `lifecycle-alerts.ts:41-91`; `undeliveredCardWhere` (`lifecycle-alert-filters.ts:17-21`); dedupe is one per order per 24h (`:56-60`), no cap and no escalation past the daily admin digest
 - fix: **Product call, direction left open** - a bound (stop after N), an escalation (after N, hand to an admin and stop reminding the seller), or a single notice. A nag with no exit is not a reminder: the message itself says "Do not mark delivered without evidence", so an honest seller has nothing to do that stops it
 - **DECIDED and DISPATCHED (2026-12-06 14:25):** the card-delivery reminder stops when the order's status leaves the awaiting-delivery state, and caps at three reminders regardless - with the cap described as a backstop rather than the design
 - owner: `code` - **the hygiene scope, behind 273**

- **228** (108+) - Five job-file admin recipient lookups still resolve the admin by hand and skip silently when there is none (the job surface of 185)
 - **CLOSED by #614 `2dd2c62f`** (merge pass 17:10; evidence in the rows file)
 - where: `order-lifecycle.job.ts:758-759` (silent return at `:762`), `:881-882` (`:885`), `:1280-1281` (`:1284`), and two in `order-notifications.job.ts` - all bare `findFirst({ where: { role: 'admin' } })`. Read at `813b723d`; #531 converted the controllers only
 - fix: One line per site - `const adminUser = await adminRecipient(logger);` - the call sites already use the `adminUser?.id` shape the helper returns
 - owner: `code`, **sequenced after #529** and with this block's lifecycle scope: #529 is editing both job files now, and `order-lifecycle.job.ts` is already theirs

- **220** (108+) - The order confirmation promises a shipping email that does not exist, and its delivery estimate is hardcoded
 - **CLOSED by #636 `e2a768b6`** (merge pass 17:28; evidence in the rows file)
 - **re-located at `786d9a4b`** (it had gone missing when the files it named moved): the promise is `packages/mail/templates/order-confirmation.ejs:228` - "We'll send you a shipping confirmation once your order is on its way" - and `:230` hardcodes "Expected delivery: 3-5 business days". There is no shipping-confirmation template: `packages/mail/templates/` holds 13 and none of them is one, and `order-notifications.job.ts:104` sends only `order-confirmation`. The order row already carries `estimatedDeliveryAt` (used by `case-rules.ts:116-123`), so the fix has a real value to render.
 - where: `packages/mail/templates/order-confirmation.ejs:233 (shipping confirmation),:235 (3-5 business days); no shipping email among the 13 templates and none sent; the data built at order-notifications.job.ts:101-121 passes no estimate although schema.prisma:555-556 carries estimatedDeliveryAt`
 - fix: Drop the shipping-confirmation line or send the email; take the estimate from `estimatedDeliveryAt` when it exists and say nothing when it does not
 - **Not the defect:** the Track button works (`orderTrackingUrl` is `/order/{id}` and that page renders status), and `estimatedDeliveryAt`/`estimatedDeliverySource` already exist and are already read by case eligibility - so the estimate is data plumbing, not new data. Cheapest honest fix is removing the promise and the estimate unless a shipping-confirmation email is actually wanted
 - owner: `code`, **sequenced after #529** - both files are row 14's reserved paths, one scope at a time in them

- **14** (audit) - **CLOSED by #529, `5bf8494` (2026-12-06)** - Shipping is not a real number anywhere: `shippingFee` is a hardcoded 0 and never written to the order. **Owned by the lifecycle scope **, including the cart's free-shipping banner and the Shipping totals line - those hunks are theirs to edit; other scopes leave them alone
 - where: `order-notifications.job.ts:85 (const shippingFee = 0),:115-116`
 - fix: One source for the fee, written to the order, or remove the field and the cart's free-shipping claim. **Coverage count: three shipping claims, not two** - the cart's free-shipping banner, the Shipping totals line, and the abandoned-cart email's "Free Shipping on orders over 1000 EGP" (`packages/mail/templates/abandoned-cart.ejs:175`), all three removed in #529. That third one is closing, not a new defect
 - reserved paths: `apps/user-ui/src/app/(routes)/cart/page.tsx`, `apps/user-ui/src/shared/components/cart/SideCart.tsx`, `apps/user-ui/src/shared/widgets/CategoryBar.tsx`, `apps/order-service/src/jobs/order-notifications.job.ts`, `packages/mail/templates/order-confirmation.ejs`. Other developers avoid row 14 shipping hunks in these files.
 - owner: `code` (lifecycle scope, same scope as 184 and 13)



### Block 4 - seller-ui
- **284** (108+) - The seller dashboard shows two numbers called Total Revenue: the KPI sums `orders.total` (net of coupon), the top-selling card sums gross line price times quantity over products that still exist
 - where: KPI `prisma.orders.aggregate({ shopId, status: "Paid" }, _sum: { total })` (`apps/seller-service/src/utils/dashboardData.ts:239-245`) with `orders.total = orderTotalBeforeDiscount - shopDiscount` written at checkout (`apps/order-service/src/controllers/order/payment.ts:1049-1054`); card sums `item.price * item.quantity` (`dashboardData.ts:563-573`) over `order_items.price = sale_price` (`payment.ts:1075`)
 - three gaps: coupon discount, products that no longer exist (card query reaches only items of products the shop still has, `:554-561`), and population (no status filter on the card today - row 274)
 - fix: design decision for Zeyad - (a) net of coupon to match the KPI, which needs a written allocation of each order's `shopDiscount` across discounted lines (no discount field on `order_items`; cap at `discountedTotalHere`, `payment.ts:1041-1048`), a visible drop for couponed shops, and a rule for gone products; or (b) gross, which costs a label: the card stops being called Total Revenue and the KPI stays the money figure
 - **rides with 270, which is now decided** (a revenue figure must not include refunded money, and the label must say what it sums) - this row is the label half, not a separate design call
 - owner: `code` - the same owner as 270

Two rows on one page plus a deletion; no backend change.

 - **ASSIGNED with 270 to (label half)**
- **16** (audit) - **CLOSED by #538, `634236cd` (2026-12-06)** - Seller “Total Revenue” is the sum of the rows on screen and the fee is computed in the browser
 - where: `seller-ui dashboard/payments/page.tsx:28 (orders.reduce) and:100,:117 (Math.floor(total*100*0.1))`
 - fix: A server-side total and fee on the payments endpoint
 - owner: `code`

- **17** (audit) - **CLOSED by #539, `152a90e4` (2026-12-06)** - Cash-on-delivery sales never appear in a seller's Payments, because the query forces status=Paid
 - where: `seller-ui dashboard/payments/page.tsx:18 (status=Paid)`
 - fix: Include COD orders once collected, or label the page as card-only
 - owner: `code`

- **232** (108+) - **CLOSED by #535, `62e556f` (2026-12-06)** - The seller order page discards the server's refusal and shows "Failed to update status."
 - where: `apps/seller-ui/src/app/(routes)/order/[id]/page.tsx:173-185` - the handler is `catch {` with no error binding (`:180`), so `:181-182` set the same generic string for every failure. The admin page does it right: `apps/admin-ui/src/app/order/[id]/page.tsx:129` uses `err?.response?.data?.message ||...`
 - fix: Bind the error and prefer `err?.response?.data?.message`, as the admin page does - one line. Matters as soon as #535's transition guard lands, because its whole value is the sentence it returns
 - **FIXED ON #535'S HEAD `559b54c` (`e3a9337` is superseded), still open until it merges:** the passthrough set is 400, 409 and 422 - those show the server's sentence; everything else, **including 401 and 403**, keeps "Failed to update status.", so a session that expired mid-click is not told so in the route's words. The mapping lives in the 5xx mapping now lives in `apps/seller-ui/src/shared/utils/update-status-message.ts` (server sentence only when status < 500 and the message is a non-empty string, else "Failed to update status."), called at `seller-ui.../order/[id]/page.tsx:185`, with `tests/unit/seller-update-status-message.spec.ts`. `b0568299` is superseded
 - owner: `code` (UX, seller-ui) - **fixed on #535's branch, not merged.** Head `b0568299`: the catch binds the error (`seller-ui.../order/[id]/page.tsx:180`), reads `err?.response?.data?.message || "Failed to update status."` (`:184`) into the toast (`:185`), and the same PR disables the jump options in both selects. Only the merge is left

- **104** (audit) - **CLOSED by #540, `4130d783` (2026-12-06)** - The demo page ships: /verification-demo renders mock sellers and is reachable by URL
 - where: `seller-ui src/app/(routes)/verification-demo/page.tsx`
 - fix: Delete it, or gate it behind a build flag
 - owner: `code`



### Block 5 - refunds and buyer copy

27 only: the payment-success page. Row 11 is in the bottom group for an existing-policy escalation/reconciliation review. A platform-funded fallback is excluded under the recovered seller-funded policy.

- **223** (108+) - The `failed` view says "You have not been charged" from a query parameter the buyer can edit
 - where: `payment-success/view.ts:21-26 (redirect_status=failed -> 'failed' with no server check); page.tsx:111 (the claim);:27-31 (the failed view skips the order lookup entirely)`. Contradicts the file's own rule at `view.ts:30-31`; the other four views all hedge
 - fix: Decide `failed` from the session's orders like everything else - say "not charged" only when the server shows no paid order for that session, otherwise fall to `unconfirmed`, which already has the right words. #527 is in flight on this page, so sequence with it
 - owner: `code`




### Block 6 - admin-service, admin-ui and session identity
- **289** (108+) - Cookie-authenticated GETs change state and the Origin backstop ignores GET by design, so any state-changing GET is CSRF-able with nothing behind it
 - **CLOSED by #605 `ee5e0943`, both halves, checker rule included `WRITES_ON_A_READ`** (corrected 17:14)
 - scope, which is part of the finding: the security scope's scan covered auth, product and seller on the first pass (none) and all eight services on the second
 - where, verified at `64748ee2`: `GET /order/api/verify-payment-session` slides the window (`payment.ts:1430`) and deletes an expired session (`:1437`); `GET /recommendation/api/get-recommendation-products` writes `prisma.userAnalytics.update` (`recommendation.ts:92-98`); `GET /admin/api/chats/:conversationId/messages` writes an audit row (`chats.ts:139`, route `admin.routes.ts:93`). The review counts four writes, I found three routes - the fourth is the slide inside verify-payment-session, or a route I did not locate
 - why: `SameSite=Lax` sends cookies on a cross-site top-level GET, and `STATE_CHANGING` is a method allowlist (now `packages/middleware/origin-backstop.ts:25-31`; it was `api-gateway/src/main.ts:107-115` before #569), so GET never reaches the backstop. Nothing exploitable today - analytics write, window extension, audit row
 - fix: Origin/Referer on the handlers, or a POST for the session-deleting one; plus a checker rule (the security scope's) that a GET handler writing to the DB or Redis needs an explicit allowance
 - owner: `code` / hygiene, unclaimed - checker half with the security scope
- **287** (108+) - A bare visit to any of the four listing pages can throw "Maximum update depth exceeded": the filter effect depends on the price range's identity, two writers hand it a new array with unchanged values, and each new identity buys a `router.replace` that re-renders the writer
 - reproduced by CI, not by me: `BLOCKING: user-ui desktop /offers` on #544, run 47641783002, stack through `OffersContent.useEffect` -> `router.replace` -> `updateURL`; the header's nav items are all bare paths (`configs/constants.tsx:8`, `:12`, `:16`, `:20`)
 - mechanism: effect at `offers/page.tsx:284-300` depends on `priceRange`; ceiling writer allocates `[0, priceCeiling]` (`:159-166`), URL parse writer allocates from the query (`:190-196`); same shape on `todays-deals`, `trending`, `products` (`:111` each), and `shops/page.tsx:60` has the unguarded replace with buyer-only deps and no ceiling writer
 - Suspense exists (`offers/page.tsx:666-676` wrapping `OffersContent`); the earlier "no boundary" was wrong. Candidate 1 (remount on params change) tested three ways - RSC delayed 300ms and 1200ms, per-mount counter, no spinner, mounts 2 (StrictMode pair), one write - did not reproduce; Next updates searchParams client-side
 - fix in flight, #570: URL compare before replace (`:110-118`) and `rangeForCeiling` returning the same reference (`configs/price-range.ts`); the second guard is a belt, the URL compare is the fix. 17 cases in `tests/unit/listing-url-loop.spec.tsx`; a stub does not reproduce the loop, so the CI browser job is the verdict; counters to print on failure are a mount counter, the ceiling log and a write counter inside `:289`, and zero rows does not reproduce
 - intermittent, kept as the scope wrote it: pass at `93cc649`, fail at `f3b144e`, pass at `0ef5508` (a merge with no fix), cancelled heads unknown rather than green
 - **CLOSED by #570 `d8b7a7c9`** - `updateURL` returns without calling `router.replace` when the query string it would write is the one already on screen (`offers/page.tsx:116`, and the same guard on products, todays-deals, trending, shops), and `rangeForCeiling` hands back the array it was given when the ceiling has not moved (`configs/price-range.ts:26-30`). 17 cases in `tests/unit/listing-url-loop.spec.tsx` (256 lines). The shops guard compares the encoded string on both sides, which the commit says was broken before.
- **288** (108+) - The route-guard checker's ALLOWED register still trusts prose: an entry whose reason names a guard but sets no `guard` field waives the route unconditionally
 - **CLOSED by #581 `786d9a4b` (2026-12-06)** - the prose rule is in the checker: `GUARD_PROSE` (`scripts/check-route-guards.js:149`) fails any entry with no `guard` whose reason leans on one (`:181-182`), and the comment at `:138-146` states why prose cannot be the proof. 295 is the residual: the vocabulary is a partial net, so the rule catches some leaning and not all.
 - where: the field exists and is checked (`scripts/check-route-guards.js:583-596`, pinned by `tests/unit/route-guards.spec.ts:140-142`), twelve entries carry it, and nothing forces it - a new entry with a guard-naming reason and no field passes
 - same class as 246; fix is a rule plus a fixture: a reason matching the guard vocabulary must carry the matching `guard`, and `guard` must name a known guard
 - owner: `code` / hygiene - **#581 is open for this row** (head `0031cc65`, base `4ec3a2ce`, `scripts/check-route-guards.js` and its spec only) and needs the verification pass, which the maintainer is arranging; unclaimed until it lands. Tooling, no runtime behaviour
- **285** (108+) - A refresh that fails for a reason that is not a refusal signs the user out and leaves the refresh cookie in the jar, so the sign-out does not hold
 - **CLOSED by #595 `735df7f3`** (merge pass 17:10; evidence in the rows file)
 - where: seller-ui `apps/seller-ui/src/utils/axiosInstance.tsx:141-146` catch -> `handleLogout` `:37-43` (`/login`); admin-ui `apps/admin-ui/src/utils/axiosInstance.tsx:126-139` -> `:33-39` (`/`), with `isLoggingOut` left true at `:30`/`:34` so no retry happens in that page; user-ui `apps/user-ui/src/utils/axiosInstance.ts:367-382` -> `handleLogout` `:148-157`, only on the five protected routes `:179-185`
 - failures that land here: a 5xx from the refresh route, a network error, and the 400 that means no cookie. At master no path clears the cookie on a refusal either (#561 revokes the key, #568 - unmerged - adds the clear)
 - reload re-signs them in: reasoned from the code, not measured - a protected page calls the API, gets 401, refreshes with the still-valid cookie. In admin-ui only on a reload, because `isLoggingOut` blocks the in-page retry
 - fix: per branch - do not sign out on a transient failure, and clear server-side whenever the client decides the session is dead. The question is which failures are refusals, not "clear on all of them"
 - owner: `code`, unclaimed - session hygiene, three clients
- **286** (108+) - A refresh whose token never verifies leaves the dead refresh cookie in the browser; measured by the review (revoke the account's keys, then refresh: "No refresh token provided", no clear) **Survives #568:** that PR clears the cookie on the `SESSION_STALE` refusal (`user-auth.ts:470`) and leaves this branch alone - the token never verifies here, so the role is unknown and the fix has to carry the presented names.
 - **CLOSED by #574** - the unverifiable-token branch clears the cookie it was presented: `if (!decoded)` -> `clearRefreshCookieNamed(res, candidate.name)` (`auth-service/src/controllers/auth/user-auth.ts:401-409`).
 - where: `apps/auth-service/src/controllers/auth/user-auth.ts:348-356` builds candidates as values (names dropped), `:372-376` answers the ValidationError with no `clearAuthCookies`; the helper is at `apps/auth-service/src/utils/cookies/setCookie.ts:36-42` and is called at `:290`, `:541`
 - why not a copy of #568's call: `decoded` is null so the role is unknown, and `wantedRole` narrowed which cookie was considered (`:341-347`), so the clear must be the names actually presented - carry the name with the candidate (the code keeps the matched value at `:361-368`, not the name) and use `getAuthCookieOptions()`
 - test: present a cookie whose key is deleted, assert the response and that `Set-Cookie` expires the presented refresh name and no other role's name
 - owner: `code`, unclaimed - auth-service, one branch
- **283** (108+) - An admin can see an order but not who bought it: the table prints a name only, the detail response carries no buyer, so support cannot reach the person who paid
 - **PARTIAL: detail half by #626 `035de7f9`/#627 `8006b6aa`; list and closed-buyer (355) open** (merge pass 17:10)
 - where: `apps/admin-ui/src/app/dashboard/orders/page.tsx:313` renders `order.user?.name ?? "Guest"` and nothing else; `orderDetailSelect` (`apps/order-service/src/controllers/order/orders.ts:1902-1909`) is line view + `ORDER_INTERNAL_FIELDS` (read, never sent) + items, so `getOrderDetails` returns no buyer. The list does carry it today (`getAdminOrders` includes `user: { omit: { password: true } }`, `:2810-2813`), and sellers already get `{ id, name, email }` via `orderBuyerSelect` (`:1922-1923`, `:2722`, `:2741`)
 - harm: refund disputes, wrong addresses, delivery problems and chargebacks all need the buyer, and an admin has no field to copy. Not a leak - a support gap
 - **DECIDED and DISPATCHED (2026-12-06 14:25):** the buyer's email is shown on the admin order detail for support, and must not appear on any seller-facing surface - so the first of the three shapes, with the seller-facing exclusion written into the row
 - owner: `code` - **the hygiene scope, behind 273**

#531 merged (`813b723d`) and closed 185 on the controller surface: `adminRecipient` in `packages/libs/notify/admins.ts` is the one lookup, the oldest admin every time, with a log line instead of a silent skip, used by 13 sites in orders.ts and shared.ts. **185 is closed on that surface, and the five job sites it did not convert are row 228 in Block 3, sequenced after #529. Row 186 keeps its fan-out claim: one row for one admin is still the design, and neither the recipient lookup nor the admin list filters a soft-deleted admin even though `deleteUser` soft-deletes.

admin-service routes and users, order-claim-filters.ts, packages/middleware. #522 merged (`f8c602c`): 206 is unblocked, the stamp it reads exists at `orders.ts:147-159`. **206 is the row and 215 is folded into it** - one field, one fix, and it is now a decided shape, not a design question. #524 (row 129) is live and blocked on a mixed-cookie recovery fix.

- **26** (audit) - A deleted buyer is locked out of their own open orders
 - where: the admin delete is a soft delete of the user row only (`admin-service/src/controllers/admin/users.ts:149-152`, orders deliberately untouched), and three gates then refuse the buyer - login (`auth-service/src/controllers/auth/user-auth.ts:255`), refresh (`:435`), and the middleware every buyer route sits behind (`packages/middleware/isAuthenticated.ts:208-213`, 401 "Account has been suspended or deleted."). The buyer order list is behind all of them (`order-service/src/routes/order.routes.ts:264`)
 - harm: the buyer loses tracking, cancellation while it is still cancellable, and any return or refund request on orders they paid for, while the seller still holds the order and is told to fulfil it. The deletion notifies nobody and the return window runs from delivery, so the right to act on money already spent can expire while they are locked out
 - fix: a read-only path for a closed account - the narrowest version is an explicit allowance in `isAuthenticated` for GETs on the account's own orders, with every write path still refusing; the broader version is a closed-account state that keeps order access and a notice on deletion
 - owner: `code` - **the route-guard scope (285/286's owner), after #574** (dispatched 2026-12-06 13:48). **Narrow version only:** a named read-only allowance for a deleted row's own orders, every write still refused, and stop-and-report rather than widen `isAuthenticated`. The closed-account state and the deletion notice go to Zeyad as a product decision, not into code tonight. Full text in the rows file

- **150** (108+) - **CLOSED by #528, `2a33495` (2026-12-06)** - Admin write routes have no rate limiting
 - where: `admin-service: no rateLimit anywhere in src (grep returns nothing)`
 - fix: The shared limiter, mounted on the write routes. **Still open on master after #525** (`rg rateLimit apps/admin-service/src` returns nothing) but **built in #528**: `4c0d596` adds `admin-service/src/middleware/write-limiter.ts` and mounts it on the write routes. Closes with #528, together with 210
 - owner: `code` - taken in #528; do not re-dispatch

- **206** (108+) - **CLOSED by #533, `f2b27c9` (2026-12-06)** - The reconciliation stamp is one-way, so a stamped order is permanently unclaimable and "re-source" is not executable. **215 is the same defect and is not a second row**: 206 states it from the re-source side, 215 from the claim side. One field, one missing action, one fix **Caveat: with 215.**
 - where: `order-claim-filters.ts:17-24 (AND: [unset("needsReconciliationAt")]), used at shared.ts:372; stamp written at orders.ts:152 inside:132-190, called at:739-741`. Nothing else in order-service reads, clears or exposes the field, and no admin route touches it
 - fix: **Decided - build this shape.** An admin-only explicit action that records who cleared it and why, and **re-checks that the stock is actually available at the moment of clearing** rather than trusting that someone said it was. **Rebuilt in #533:** the clear now completes the order through `completeOrders` rather than only removing the stamp, and if completion fails it refuses and leaves the stamp in place - which is the right shape, because a stamp removed without the order moving leaves it claimable and payable with nothing done. The route and the audit call are the scope's
 - owner: `code` - **TAKEN: the security scope, PR #533**, head **`636f078`** (`fd75a5d` is superseded; `1b30985` was the first cut, `fd75a5d` added the `include: { items: true }` fix CI asked for). **Being rebuilt so the clear completes the order through `completeOrders` instead of only removing the stamp, refusing and leaving the stamp when completion fails.** **No contention after all:** the work lands in new files - `controllers/order/reconciliation.ts`, `utils/reconciliation-stock.ts`, the route `/admin-clear-reconciliation/:orderId` and a schema change - and does not touch `orders.ts`, so it is not sequenced behind Block 1 or #526. The shape as built matches the decided one: admin-only with `isAuthenticatedFresh`, a reason of at least 5 characters kept on the order, its own per-account limiter, `heldUnitsByProduct` plus product `stock` compared through `shortfallsAtClear`, and a refusal with a warning log when the units are short. The security review is reading the stock re-check
 - **CodeQL on this head: a fourth alert, "authorization but not rate-limited" on the new `POST /admin-clear-reconciliation/:orderId`.** Read at `636f078`: the route **does** carry a limiter - `reconciliationAdminRateLimiter`, built by name at `apps/order-service/src/routes/order.routes.ts:217-229` (Redis store, per-account key, its own bucket) and mounted at `:234` after `isAuthenticatedFresh` and `isAdmin` (`:230-236`). So the alert is not "there is no limiter"; the plausible cause is the scanner not following a limiter bound to a const and passed by name - the comment at `:214-216` says naming it is the shape the repo's static analysis recognises, and it fired anyway. The scope is tracing whether the limiter is unreachable from the mount or the scanner cannot model the shape. **Not a row until that is known**

- **129** (108+) - **CLOSED by #524, `73985ba5` (2026-12-06)** - a role denial answers 403 and the clients stop treating it as a logout, with `authorize-roles-status.spec.ts` and `role-session-recovery.spec.ts`. Role denial answers 401, and admin-ui treats 401 as logout, so a denied user is signed out
 - where: `packages/middleware/authorizeRoles.ts:44-52,:78-80 (AuthError); admin-ui 401 handling`
 - fix: A 403 for a role denial, and admin-ui must not log out on it
 - owner: `code`



- **224** (108+) - The admin products list shows a hollow box for a product with no image, and its alt is the image URL
 - where: `apps/admin-ui/src/app/dashboard/products/page.tsx:354-358` - `images?.[0]?.url` for both src and alt after #525; empty cell reads as a failed load, alt announces a URL or nothing
 - fix: A "no photo" placeholder that says so, and `alt` = the product title in both cases. Cosmetic, admin-ui only; the crash half is already closed by #525
 - owner: `code`

- **225** (108+) - `tokenVersion` ends an access token, not a session; the bump/revoke pairing is asserted nowhere and four password paths bump before they revoke
 - **CLOSED WHOLE by #557 `f5b7a777`** - both halves. The ordering: the four password paths now end the sessions *before* the password write through `endAllSessionsOrFail` (`apps/auth-service/src/utils/end-sessions.ts`), so a failed revoke leaves the password unchanged rather than changed with the family still able to refresh, plus `endStraySessionsAfterWrite` for a login that lands in the gap (`password.ts:70-81` and its three siblings). The missing invariant: `tests/unit/password-revoke-before-write.spec.ts` (246 lines) and `tests/unit/token-version-bump-paired.spec.ts` (262 lines), which is the assertion the row said existed nowhere. 225b had already closed in #561.
 - where: `isAuthenticated.ts:142-147` (tv vs row -> 401 SESSION_STALE); refresh re-signs at the row's current tv (`access-token.ts:5-11`); real ending is `revokeAllRefreshTokens` (`refresh-tokens.ts:68-85`, unguarded Redis scan+del) at `password.ts:69/72`, `:143/146`, `:210/214`, `:283/288` - bump first, revoke second, no try/catch; logout does revoke then bump and reports `sessionEnded` (`user-auth.ts:503/507/514`, `seller.ts:538/542/549`)
 - fix: **Both halves.** Revoke before bump, or make a failed revoke fail the change instead of leaving a committed password change with live sessions; and assert the invariant so a new bump site cannot ship unpaired. Security
 - owner: `code`

- **291** (108+) - A seller list row carries no `phone_number` and no `country`, so the users-page edit modal opens blank for a seller who has both
 - **CLOSED by #584** - fixed by removing the path rather than widening the select: the edit modal seeds only `{name, email, role}` (`users/page.tsx:475-482`), the promote-to-seller option, the phone/country requirement and the promote mutation are gone (comment at `:874`), and `isSellerRow` replaces the `entity.phone_number` signal. Residual, not a row: `getAllSellers`' select still carries no `phone_number`/`country` (`sellers.ts:39-56`) and nothing reads them from a list row now.
 - where: `getAllSellers`'s explicit select (`apps/admin-service/src/controllers/admin/sellers.ts:36-52`) carries id, name, email, createdAt, isDeleted, isBlocked, blockedAt, deletedAt and `shop{name, avatar, address}` - no `phone_number`, no `country`. `getAllUsers`'s select (`users.ts:38-48`) carries neither either. `apps/admin-ui/src/app/dashboard/users/page.tsx:435-441` seeds the edit modal from the list row (`phone_number: entity.phone_number || ""`, `country: entity.country || ""`), and `:351` treats `entity.phone_number` as the signal that a row is a seller - an arm that can never fire, because no list sends the field. The detail panel reads both from `getSellerDetails` (`:977`, `:980`), which does carry them, so the detail is fine and the list row is the gap
 - harm: an admin editing a seller sees blank phone and country; if they switch the role to seller the form refuses with "Phone number and country are required to promote to seller." (`:448-453`) until they retype values that already exist, and `promoteUserToSeller` refuses server-side for the same reason (`users.ts:383-388`). Nothing is overwritten - `updateSeller`'s PUT writes name and email, `updateUser` writes `{name, email, role}` - so the cost is an empty form and a false requirement, not data loss
 - fix: add `phone_number: true` and `country: true` to both selects, through `sellerView("adminList")` in `packages/libs/user-view.ts` once #572 lands - it is not on master at `3404445e`, so today the fix is the two explicit columns - so the list and the detail answer from one definition
 - test: a unit case on `getAllSellers` asserting the compiled select carries `phone_number` and `country`; fails on master, passes after
 - owner: `code` - **the hygiene scope, after #571** (dispatched 2026-12-06 13:47). Two corrections folded in: the withdraw page is not involved (its modal edits `{name, email}` only, `withdraw/page.tsx:22-25`, `:163-166`) and `sellerView()` does not exist at `3404445e`, so #572 is unmerged and the two explicit columns are the fix today
- **292** (108+) - The admin users page filters by role in the browser over a single server page, so "Admins" shows only the admins that landed on that page and the header's "X of Y" compares that filtered count to a population total
 - where: `apps/admin-ui/src/app/dashboard/users/page.tsx:256-266` filters `entities` - one fetched page - by `roleFilter`; the fetch (`:194-234`) sends `page`, `limit` and `showDeleted` only; the header prints `{filteredEntities.length} of {meta.totalUsers || entities.length}` (`:534`). The server's `where` has no role branch at all: `getAllUsers` builds it from `showDeleted` alone (`apps/admin-service/src/controllers/admin/users.ts:25`)
 - harm: with 20 users per page and admins spread across pages, an admin who filters to Admins sees an incomplete list and a count that reads as the population. In "all" mode the two lists are paged separately and the code's own comment (`:250-253`) says the merged view returns no `totalPages`, so the pager is a no-op there
 - fix: a `role` parameter on `getAllUsers` (`where` gains `role` when it is one of the two valid values) plus a `total` for the filtered set, and the page stops filtering client-side. Until then the header must not print a number that reads as a population - the smallest honest version is this page's count, labelled as this page's
 - test: a server unit case that `getAllUsers?role=admin` returns only admin rows and a `total` counting the whole filtered set, with more admins than one page holds; fails on master
 - owner: `code` - cosmetic/UX. **unowned**
- **293** (108+) - The seller top-selling card's revenue is gross of refunds, because `saleOrderWhere` keeps a refunded order at `Paid` - a money label, not a money bug
 - where: `packages/utils/order-status.ts:33-42` filters `status: "Paid"`, and its own comment records that refunded orders are an open question (row 270). Used at `apps/seller-service/src/utils/dashboardData.ts:137` and `:561`, and `apps/admin-service/src/utils/dashboardData.ts:43`, `:171`. The card renders `formatEgp(product.revenue)` (`apps/seller-ui/src/shared/components/dashboard/TopSellingProducts.tsx:225`, `:234`, `:252`) and the header sums the five rows under "Total Revenue" (`:141-145`)
 - harm: a seller who refunded an order still sees that money in the card and its total, with nothing on screen saying so. No arithmetic is wrong - every figure is a sum over Paid orders - so the defect is the label inviting a net reading. Cosmetic, and the reason it is worth a line: it is a money label
 - fix: the label, not the query - "Revenue (paid orders, before refunds)" or "Gross", with refunds named separately once 270 decides whether a refunded state exists. Filtering refunds out of `saleOrderWhere` to fix a label would change every money figure in the product
 - test: a render test with one refunded Paid order asserting the label names the refund exclusion; fails on master. There is no behaviour to test
 - **UNPARKED: 270 is decided** (net of refunds, and the label must say what the figure sums), so this is the label half of that change and rides with it - the wording is now "net of refunds" rather than "gross"
 - owner: `code` - the same owner as 270


 - **ASSIGNED with 270 to (label half)**
- **295** (108+) - The route-guard checker's prose net is a partial vocabulary, so a reason can lean on a guard and still waive - the net should be inverted to allow only reasons that say why a route is genuinely unguarded
 - where: `scripts/check-route-guards.js` on #581 (head `0031cc65`, unmerged at `4ec3a2ce`): `GUARD_PROSE` at `:142` and its application in `entryProblems` at `:174-175` - an entry with no `guard` may not use the vocabulary, which the comment at `:138-141` states. The guard-name half derives from `GUARDS`' keys (`:74-112`, checked at `:154-156`) and maintains itself; the prose half is a hand-written alternation
 - measured, not reasoned: I ran the pattern against leaning phrasings. It catches "guarded", "gated", "authenticated", "requires login", "requires a session", "requires an account", "logged in", "signed-in". It passes all six the maintainer named - "behind the session", "needs auth", "auth'd", "for members only", "requires a token", "account holders only" - and also "behind the auth middleware", "session required", "token required", "members only", "has a valid token", "only the owner", "requires a buyer account". 11 of 22 leaning phrasings pass
 - harm: a reason can lean on a guard, waive, and read as caught. Worse than the gap is the confidence: a reader who sees the rule and not its vocabulary takes prose leaning as handled, in the one file whose job is to be exhaustive
 - fix: invert it. For an unguarded basis allow only a vocabulary that says why the route is genuinely unguarded - public, signed, no session, webhook, callback, link - and fail everything else, so the gap is bounded instead of open and the guard-name list can eventually go
 - test: fixtures with each gap phrase on a `public-read` basis must produce a violation, and every honest reason in the current ALLOWED list must still pass - so the change is a rewording pass that shows its size, not a silent pass
 - risk: medium - it will fail entries that are honest today and need rewording, so read the current tree before tightening the rule
 - owner: `code` / hygiene - the route-guard scope's file (the verification pass found it while clearing #581; follow-up, not a defect in that PR - #581 merges with the limit stated in a comment). **unowned**

- **296** (108+) - **CLOSED by #590 `613656e7` (2026-12-06)** - The seller abandonment read loaded the shop's whole abandoned history with line items on every dashboard load
 - both figures are one aggregation each through `apps/order-service/src/utils/product-line-totals.ts`, joined in the database; the commit credits 271 for removing the incidental thirty-day cap that had been hiding the cost
- **299** (108+) - The CSRF gap 297 covers in auth-service also sits on the other services' cookie-authenticated writes, and the security scope's client scan found the call sites
 - **PARTIAL (merge pass 17:42):** 1 of 6 done, the blog service, #641 `27eab05e`
 - where, verified at `786d9a4b`: admin-ui `dashboard/users/page.tsx` carries 17 `withCredentials` calls, `dashboard/withdraw/page.tsx` 4, `hooks/useBlogs.ts` a `put` and a `delete` with `withCredentials` (`:73`, `:97`), and `dashboard/abandoned-carts/page.tsx:123` a bare `fetch` POST to `/product/api/abandoned-cart/admin/force-trigger/:userId` with no credentials option at all - same-origin `fetch` sends cookies by default, so it is cookie-authenticated without anyone choosing it. None of them carries a token
 - harm: the same residual as 297 - `COOKIE_SAME_SITE=none` removes the Lax layer, and a sibling subdomain is same-site so Lax sends the cookie anyway; what stands behind it is the gateway Origin backstop, which does not look at GET and lets a request with no Origin through
 - fix: the same mechanism as 297, landed as a second PR after it rather than a parallel design - a per-service control on the cookie-authenticated writes, and the bare `fetch` call given an explicit `credentials` choice so the next reader can see it was decided
 - **the seller-service half, verified at `786d9a4b`:** `apps/seller-service/src/routes/seller.routes.ts:102-103` - `POST /follow-shop` and `POST /unfollow-shop`, both `isAuthenticated, hasUserAccount` - are cookie-session routes outside auth-service and belong in this row. The auth-service copies of the same two routes have no UI caller, so 297 covers them with no client work
 - **the design decision, recorded so nobody writes a second copy (2026-12-06 14:26):** the CSRF middleware is being written in `packages/middleware` beside `origin-backstop.ts`, and mounted only in auth-service for now. So this row is a **mounting job in four services - admin, order, blog, seller - plus the client helper**, not a design job
 - owner: `code` / security, **unowned** - sequence behind 297, do not run two CSRF designs in parallel
- **300** (108+) - Seller identity documents uploaded before verification uploads were made private are still live on a public ImageKit URL, and nothing in the app can re-sign them
 - **CLOSED by #619 `5756d5fa`; support half void** (merge pass 17:10; evidence in the rows file)
 - where, verified at `786d9a4b`: new uploads are private (`apps/seller-service/src/controllers/seller/verification.ts:129`, with `:137` refusing an upload the API did not report as private); `packages/libs/imagekit/verification.ts:6` mints signed URLs with a 600s TTL and `:22-23` returns `undefined` for anything that is not a stored path - so a row holding a public URL is never signed and never expires. `scripts/purge-public-verification-files.mjs` exists (dry run by default, `--apply` to delete, listing `/seller_verification` at `:56`) and has not been run
 - harm: identity documents - `idFrontImage`, `idBackImage`, `personalImage`, `contractSignedImage` and their file ids - fetchable by anyone holding the URL, indefinitely. Worse than its size because the exposure is other people's ID documents, not the platform's data
 - **why it is urgent rather than tidy:** a row holding a public URL is never signed and never expires, so nothing in the app will ever age it out. Only the purge deletes it
 - fix: run the purge script's dry run first and count the sellers it names; if they are real sellers, deleting costs each a re-upload, so the run is a decision per seller or a decision to notify all of them, not a sweep - the script's caution at `:12-13` is the design, not an obstacle
 - **blocker before the count:** the dry run needs the live database, and no owner sandbox here has `DATABASE_URL`. The connection is a secret that does not exist in any scope environment and must not be pasted into a chat message - the lifecycle scope hit the same wall on a count earlier tonight. So the count is one command but it needs a live-database route arranged first, or it will stall on the first run
 - owner: `code` / security, **unowned** - and it needs the count before anyone deletes

- **301** (108+) - **CLOSED by #602 `5864de4f` (2026-12-06)** - The buyer inbox lost a paged-back thread on a browser reconnect
 - the thread query sets `refetchOnReconnect: false` (`inbox/page.tsx:142`) and the page's own reconnect path, guarded by `page === 1` (`:383`), does the refresh alone - the low-risk shape the row named
- **302** (108+) - **CLOSED by #597 `76c44942` (2026-12-06)** - The websocket handshake verifies only the first access cookie it finds, so a dead cookie in front of a live one refuses the session - the admin cookie was the fallback only when the other two were **absent** rather than stale
 - closed whole: `packages/middleware/verify-access-token.ts` now collects every present cookie in `SOCKET_COOKIE_ORDER` order into `candidates` and loops `jwt.verify` over them, returning the first that verifies and throwing the first error only when none do. The comment at `:48-53` states the defect in the same words the row used - "the admin cookie in particular was a fallback only when the other two were absent, never when they were stale"
 - the bearer carve-out the scope asked for survived and is now argued in the code (`:64-75`): a bearer is the fallback for a client that sends no cookies at all, and a valid bearer does not re-identify a browser whose cookies all failed, because the header can be set by script and the cookie cannot. If a review wants that widened, that is a new change with its own row - it is not a reopening of this one

- **303** (108+) - admin-ui latches a module-level `isLoggingOut` flag and never clears it, so a sign-out that does not navigate leaves every later 401 rejected without a refresh attempt
 - where: `apps/admin-ui/src/utils/axiosInstance.tsx:31` - `let isLoggingOut = false` at module scope, set true by `handleLogout` (`:35`), exported setter at `:43`, read at `:107` (a 401 skips the refresh entirely while it is set) and `:147` (a 401 is rejected with no refresh attempt)
 - harm: `handleLogout` sets the flag and then navigates only if the current path is not `/`, so signing out while already on `/` sets the flag and never navigates, and it stays true for the rest of that page's lifetime. The admin login lives at `/`, so signing back in there leaves every 401 rejected without a refresh attempt: the new session expires silently and the console simply fails, with nothing logged to say why. The sidebar's own logout is safe today only because it resets both flags on error and navigates with `window.location`
 - fix shape: stop treating it as a latch and tie it to the session - call the already-exported `setLoggingOut(false)` on the login success path, or derive "logging out" from the auth store instead of a module boolean, and have `handleLogout` set it only when it will actually navigate
 - test: sign out while on `/`, sign back in, then answer a 401 with a live refresh token and assert the refresh is attempted and the session survives - at master the request is rejected with no refresh ever tried
 - measured at master `8b698367` by the seller-ui scope, found while writing #595; not part of #595
 - owner: `code` - **unowned**; the seller-ui scope found it and is not taking it

- **304** (108+) - **GATE** - The typecheck gate does not cover the three UI apps or three of the services, so a type error in any of them reaches master without the gate seeing it
 - where: `npm run typecheck` covers 10 projects and excludes every `*-ui` app (user, seller, admin) plus `blog-service`, `chatting-service` and `logger-service`, recorded as known backlog. CI type-checks the UIs only through `nx affected - t build`, so a UI file whose error does not fail that build is unverified by anything
 - harm: the gate's own output reads "Every project the gate covers type-checked: 10 of them", which reads as the repo being type-clean when six projects sit outside it, and five of the ten open PRs tonight are UI-side, each verified by the scope running `tsc` against that app's tsconfig by hand - a real check, but a person remembering, not a gate
 - **the hole already has something in it, verified at `c9ec9a33`:** `apps/logger-service/src/main.ts` is red on `tsc` right now - `wsServer.on("connection", (ws)=>{` at `:24` and `wsServer.handleUpgrade(request, socket, head, (ws) => {` at `:68` are both implicit `any`, and `@types/ws` is in no `package.json` in the repo. The chatting-service scope confirmed the same two errors on master with its #598 changes stashed, so it is the tree and not a branch. It is not a production failure only because the build path does not run the same check - which is the reason the service belongs in the gate
 - the UI half is currently fine: the verification pass ran `tsc -p apps/{user,seller,admin}-ui/tsconfig.json --noEmit` at `786d9a4b` and at `8b698367`, both clean - so the row is about the next one
 - fix shape: add the three UIs and the three services to the gate's project list, or have the gate's output name what it excluded so its sentence cannot be read as covering them
 - test: introduce a deliberate type error in one excluded UI app and assert the gate goes red
 - owner: `code` - **unowned**, gate bucket; it does not displace anything in the money list

- **305** (108+) - The two reconcile jobs skip a group they cannot read instead of failing, so a connector or model change would compute zeros and write them
 - **PARTIAL: abort-and-alert by #617 `1f94d590`; key readability open** (merge pass 17:10)
 - where: `apps/order-service/src/utils/stock-reconcile.ts:175-179` and `coupon-usage-reconcile.ts:125-128` at master `8b698367` - both are Prisma `groupBy` over a `String @db.ObjectId` field (`prisma/schema.prisma:213`, `:241`), and both readers skip a group whose id is not a string rather than aborting
 - what it does wrong: the column is an ObjectId and Prisma currently hands back the string the model carries, so the comparison holds today; if that ever changes the readers do not throw, they skip every group, and the reconcile writes zeros into the reservation and coupon-usage records - a wrong number stored rather than a job that failed, the same silent-zero shape row 296 was fixed to avoid
 - fix shape: abort the reconcile when a group cannot be read, the way #590 now throws on an unknown group-key shape; the conversion already in the tree at `stock-reconcile.ts:107-125` is the reference for handling the shapes
 - test: a fake `groupBy` answering `{$oid: hex}` keys makes the job fail rather than write zeros
 - owner: `code` - **the orders scope, after #572 and the backfill**; it owns both files' area. Guard bucket, low priority, and it does not displace the money list

- **306** (108+) - Clicking Load Previous Messages in the buyer inbox snaps the list to the bottom, so the page the reader just asked for lands above the viewport and the click looks like it did nothing
 - **CLOSED by #604 `4e072fcf` + #611 `8f92f887`** (merge pass 17:10; evidence in the rows file)
 - where: `apps/user-ui/src/app/(routes)/inbox/page.tsx:412-414` at master `8b698367` - `useEffect(() => { if (messages?.length > 0) scrollToBottom(); }, [messages])` - with `scrollToBottom` at `:460-466` calling `scrollAnchorRef.current?.scrollIntoView({ behavior: "smooth" })`. The socket path calls the same helper at `:249`. Any change to `messages`, including an older-page append, fires it
 - measured by the UI review at `749b9fd5` with a stub API: the container went from 974px to 1851px of content while `scrollTop` went from 420 to 1297
 - harm: the reader asks for older messages and the view jumps to the newest, so the paging fix that shipped is invisible to them - the click reads as a no-op until they scroll up
 - **the seller inbox does not have it, and the reason is a typo worth not copying:** `apps/seller-ui/src/app/(routes)/dashboard/inbox/page.tsx:174-178` runs the same idea keyed on `[conversationId, message.length]` - the draft string, not `messages` - so an older-page append does not fire it. That dependency is itself wrong: it fires when the reader types, and never on a new message (the socket path at `:329` covers that)
 - fix shape: scroll to bottom only on the first load of a thread and on a new message when the reader is already at the bottom, and preserve the scroll position across a Load Previous append - the standard anchor-on-first-new-row
 - test: render, page back, assert `scrollTop` is at the same offset it was before the append rather than at the bottom
 - owner: `code` - **unowned**, UX bucket

- **307** (108+) - The buyer and seller inbox paging has no stable order, so **a message can be skipped with nothing failing**
 - where: `apps/chatting-service/src/controllers/chatting.ts:319-326` at master `8b698367` - `prisma.message.findMany({ where: { conversationId, AND: [unset("deletedAt")] }, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize + 1 })`, with no tiebreaker
 - what it does wrong: a message that arrives between the page-one and page-two requests shifts the window by one, so one row lands on neither page and nothing catches it - the reader never sees that message, with no error and no gap they can notice. Rows created in the same millisecond have no stable order between the two queries either, so a row can appear on both pages (the client dedupe catches that) or on neither (nothing catches that)
 - provenance: pre-existing, identical on the seller side; the client-side dedupe in #593 is the right response to the duplicate half, not the cause
 - fix shape: keyset paging on `(createdAt, id)` rather than offset, or a deterministic `orderBy: [{ createdAt: "desc" }, { id: "desc" }]` with the cursor being the last row's pair
 - test: seed 11 messages, fetch page one, insert one new message, fetch page two, assert every seeded id appears across the two pages exactly once
 - owner: `code` - **unowned**; it is the chatting-service scope's service, so it should follow 302

- **308** (108+) - The session-recovery notice expires while the condition it describes persists, so the page returns to being a silent dead end
 - where: the toast wrappers in seller-ui and admin-ui - `showToast(message, type)` at `apps/seller-ui/src/shared/components/providers/ToastProvider.tsx:43-45` and `apps/admin-ui/src/app/shared/components/providers/ToastProvider.tsx:44-46`, both setting `duration: type === "loading" ? 6000: 4000` - as used by the refresh-recovery sentence added in #595
 - what it does wrong: the message auto-dismisses after four seconds while the condition it names - a browser that cannot satisfy the CSRF check, so every write 403s - lasts until the page is reloaded or the access token expires. A user who does not read a four-second toast in the moment it appears is left with a page where every save fails and nothing on screen says why; and because neither `showToast` takes an id, each failing request stacks another identical toast instead of replacing the first, so the one chance to be understood is buried under duplicates
 - the id-dedupe pattern exists one client over: `apps/user-ui/src/utils/axiosInstance.ts` passes explicit ids on its toast calls (`rate-limit-toast` at `:92` and `:299-314`, `still-working-toast` at `:204`, `gateway-timeout-toast` at `:267`, `server-maintenance-toast` at `:395`). No `refresh-recovery` id exists at master `c9ec9a33` - that name belongs to #595's branch
 - fix shape: a persistent inline notice for this class of condition - a state flag with a place to render it per client - rather than a transient toast, with the toast id as the cheap interim
 - **measured at master `c6f0a662`** (the verification pass); the 4-second figure is read from the toast defaults and is exact at `c9ec9a33` (`duration:...: 4000` in both providers). If the row owner finds a different number on the branch, the row keeps the shape and corrects the number
 - depends on #595 and #596 landing first - **not dispatchable until they do**
 - owner: `code` - **unowned**, UX bucket

- **309** (108+) - sellers.termsAccepted is a required boolean that no legacy row carries, so the admin verification stats cannot add up and the filter cannot find the rows it is wrong about
 - where: `apps/admin-service/src/controllers/admin/verifications.ts:312` and `:316` (count where `termsAccepted` true / false), `:373` (list filter), `:322-323` and `:336-342` (acceptance rate = accepted / totalSellers). `termsAccepted` is `Boolean @default(false)` and is **not** in the target list of `scripts/backfill-legacy-defaults.mjs`
 - harm: the admin sees a terms-acceptance percentage that is wrong and cannot find the sellers it is wrong about, on the screen used to decide whether sellers accepted the contract
 - fix: the field needs the backfill (add `sellers.termsAccepted` to `scripts/backfill-legacy-defaults.mjs`) or a filter that matches an absent field; the counts and the filter must agree with `totalSellers`
 - test: seed three sellers (field absent, false, true), call the stats endpoint, assert accepted + notAccepted === total and that the `termsAccepted=false` filter returns the absent row. **Needs a database; no owner sandbox has `DATABASE_URL`**
 - owner: `code` - the hygiene scope, after 298 - the same backfill it already carries for 276/277 (Data-layer audit, read-only at `c9ec9a33`. The maintainer has confirmed the backfill list does not cover this field.)

- **310** (108+) - **DECISION - the legacy-order revenue gap: run the backfill or change the figure**
 - where: `packages/utils/order-status.ts:49-54` (`saleOrderWhere`, `isDeleted: false`), spread by `apps/admin-service/src/utils/dashboardData.ts:44` and `apps/seller-service/src/utils/dashboardData.ts:135`; the admin order list filters the same way (`apps/order-service/src/controllers/order/orders.ts:2725`)
 - harm: admin revenue and seller revenue understate by every legacy order, and both parties can open those orders and see the money - one figure filtered, one figure not
 - fix: **two routes, the maintainer's call:** run `scripts/backfill-legacy-defaults.mjs` so the rows match, or change the figure to a predicate that matches an absent field (`{ isDeleted: { not: true } }`). They have different costs: the first needs a live database and a backup, the second changes what every filtered read means
 - test: three Paid orders at total 100 each (`isDeleted` absent, false, true): assert admin revenue === 200 while the admin order list returns 2 rows and the detail returns the third - they cannot both be right. **Needs a database**
 - owner: `code` - **DECIDED 2026-12-06 15:16 - the backfill runs and the figure does not change**; blocked on the live database, not dispatchable. Owner: the backfill work (the hygiene scope's run, with the data layer told the same) (Overlaps 244 (the backfill's orders target), 276/277 (the same absent-field family on users and sellers) and 270 (which money sums are correct once the rows are right). Fold the mechanism here; do not open a second predicate change beside 270's.)

 - **VOID 2026-12-06 16:29 - the database starts empty by decision (Zeyad: "هيبقا نضيف من الاول"); nothing to backfill. The class is row 346.**
- **311** (108+) - `address.isDefault` has two definitions of "default address", and the clear-the-previous-default write cannot see a row whose field is absent
 - **CLOSED by #610 `ed5ca80e`** (merge pass 17:10; evidence in the rows file)
 - where: `prisma/schema.prisma` `address.isDefault Boolean @default(true)`; writer `apps/auth-service/src/controllers/auth/addresses.ts:85` (`isDefault: !!isDefault`); clearing at `:122-126` and `:246-251` (`updateMany where isDefault: true`); reader `apps/user-ui/src/app/(routes)/cart/page.tsx:179` (`addresses.find(a => a.isDefault)`)
 - harm: the cart preselects an arbitrary address and the buyer can ship to the old address they believed they had replaced. Address is wallet-bearing
 - fix: one definition: make the writer and the schema default agree, and make the clearing write and the reader both treat an absent field the same way - either backfill the column or use a predicate that matches absence
 - test: insert address A with the field absent, then create B with `isDefault` true; assert exactly one address reads `isDefault` true. **Needs a database**
 - owner: `code` - the orders scope, after 305 - it owns the money-path reads; the files are auth-service and the user-ui cart (No existing row covers the address surface.)

 - **VOID 2026-12-06 16:29 - the database starts empty by decision (Zeyad: "هيبقا نضيف من الاول"); nothing to backfill. The class is row 346.**
- **312** (108+) - `sliders.isActive` is read with an absent-field equality on the public endpoint and not filtered at all in the admin list, so a slider can be listed as live and never appear
 - where: `apps/admin-service/src/controllers/active-sliders.ts:14` (`isActive: true`) against `apps/admin-service/src/controllers/admin/sliders.ts:65` (admin list, no `isActive` filter). The schedule dates beside it already carry an `isSet` arm (`active-sliders.ts:18-21`)
 - harm: an admin publishes a banner that never appears, and the admin screen says it is active
 - fix: use the same absent-field handling the dates beside it already use, and filter the admin list the same way as the public one
 - test: seed one slider without `isActive` and one with true; assert the public endpoint returns both. **Needs a database**
 - owner: `code` - the hygiene scope, after 298

- **313** (108+) - `abandoned_carts.emailOptOut` is filtered with an absent-field equality in both cleanup jobs, so legacy carts and their items are never cleaned
 - where: `apps/product-service/src/jobs/cart-abandonment.job.ts:135`, `:146`, `:233`, `:254` (all `emailOptOut: false`)
 - harm: dead carts and their items accumulate indefinitely and the cleanup counts understate what is left; nothing user-visible is wrong today
 - fix: the same absent-field predicate the repo's helpers use (`packages/libs/mongo/unset.ts`), in all four sites
 - test: seed an abandoned cart with the field absent, older than 7 days; run the weekly cleanup; assert it and its owner's cart items are gone. **Needs a database**
 - owner: `code` - the hygiene scope, after 312

- **314** (108+) - `products.personalizationRequired` is a gate in the storefront only, so an order can be paid for with required personalization missing
 - **STILL PARTIAL (merge pass 17:42):** #643 `e116341f` is tests only; `revalidateSessionTotal` still skips
 - **PARTIAL (merge pass 17:28):** #624 `f9d1104d` checks at the two order-creating resolves; `revalidateSessionTotal` still skips, the decided 409 at confirm is open
 - where: `prisma/schema.prisma` `products.personalizationRequired Boolean? @default(false)`; enforcement only in the storefront (`apps/user-ui/src/shared/modules/product/product-details.page.tsx:487`, `product-card.tsx`); the order service writes `personalizationData: item.personalizationData || null` (`apps/order-service/src/controllers/order/payment.ts:1132`) and `personalizationRequired` has no occurrence in order-service
 - harm: an order lands with required personalization missing; the seller cannot make the item and the buyer has paid. Any client that is not the storefront page - retry, script, stale tab - gets through
 - fix: enforce it server-side in the checkout path, refusing a line whose product requires personalization and carries none
 - test: POST a checkout with a line whose product has `personalizationRequired` true and `personalizationData` null; expect 400. It returns 201 today
 - owner: `code` - the orders scope, after 311 - the file is `payment.ts`, which it already owns

- **315** (108+) - `orders.estimatedDeliveryAt` and `estimatedDeliverySource` have no writer at all, so the not-received gate is a flat 48 hours and the case window never closes
 - where: `prisma/schema.prisma` `orders` (both fields); readers only: `apps/order-service/src/utils/case-rules.ts:72`, `:116`, `:122` and `apps/order-service/src/controllers/order/cases.ts:70`, `:154`. `estimatedDeliverySource` has zero occurrences repo-wide and `estimatedDeliveryAt` has no writer in `apps/`, `packages/` or `scripts/`
 - harm: a buyer can open a not-received case while the parcel is still due, and a case can be opened on an order of any age. Money exposure for the seller, and the "delivered by" promise on the order is decorative
 - fix: write the date where the order is created or fulfilled, and write `estimatedDeliverySource` with it so a platform constant never reads as the seller's promise
 - test: order with no `estimatedDeliveryAt` and a not-received help request: assert eligibility refuses until the delivery date passes, and that whatever sets a date also writes the source
 - owner: `code` - **recommend folding into 220** (the delivery promise in the confirmation email, `packages/mail/templates/order-confirmation.ejs:228`/`:230`, which reads this field at `case-rules.ts:116-123`) - the lifecycle scope owns 220 and the two are one change: a promise nothing writes is not a promise (Overlaps 220 directly. If it stands alone it will be fixed twice with two different date rules.)

- **316** (108+) - `help_requests.sellerNotifiedAt` and `sellerFirstReplyAt` are never written and no notification tells the seller a request exists
 - **CLOSED by #640 `f6a66784` (notification half)** (merge pass 17:42; evidence in the rows file)
 - where: `prisma/schema.prisma` `help_requests` (both fields, with the model comment "the seller gets 48 hours to answer"); both have zero occurrences in `apps/`, `packages/` and `tests/`. The only writer of `help_requests` is `apps/order-service/src/controllers/order/cases.ts:59`, which creates no notification, and no seller-side endpoint reads the table
 - harm: buyers wait 48h for a seller who was never asked, sellers meet the situation for the first time as a case, and the admin has no record of a seller answer
 - fix: notify the shop's seller on create and set `sellerNotifiedAt`; write `sellerFirstReplyAt` on the seller's first answer, with a seller-side surface that shows the request
 - test: create a help request; assert a notification row exists for the shop's seller and `sellerNotifiedAt` is set; assert a seller reply writes `sellerFirstReplyAt`. **Needs a database**
 - owner: `code` - the orders scope, after 314 - the controller is `cases.ts`

- **317** (108+) - **DECISION - `orders.discount` and `orders.shippingFee` are two columns with no writer: drop them or wire them**
 - **CLOSED by #625 `5e42755f`** (merge pass 17:10; evidence in the rows file)
 - where: `prisma/schema.prisma` `orders` (`shippingFee Float?`, `discount Float?`). `shippingFee` has three references, all in tests (one asserts it is absent from a notification payload); `discount` is never written and never read as an order field. Checkout writes `couponCode` and `discountAmount: shopDiscount` (`apps/order-service/src/controllers/order/payment.ts:1124-1125`)
 - harm: nothing visible today. The trap is the next report, export or email that reads `order.discount` or `order.shippingFee`: it gets null and reads as "no discount" or "free shipping", which is the same shape as a wrong number
 - fix: **drop the two columns, or wire them to what checkout actually writes** - the maintainer's call; `discountAmount` is the live field and `shippingFee` has no source at all
 - test: assert `discountAmount === discount` on every checkout-created order (fails today - `discount` is null), or delete the column
 - owner: `code` - **DECIDED 2026-12-06 15:16 - leave both columns**; the change is one comment line above each field in `prisma/schema.prisma` naming it unused and naming this row, and the row closes on that. Owner: the hygiene scope

- **318** (108+) - **CLOSED by #601 `775b18d7` (the comment half; the drop is a separate follow-up)** - Four schema fields that read as features are constants
 - `conversationGroup.create` no longer writes `isGroup: false`, and the four fields carry comments naming the row (`prisma/schema.prisma:657-659` for `isGroup`)
 - **outstanding follow-up, not covered by that commit:** drop the four fields in their own release with an Atlas snapshot or `mongodump`, blocked on the same live-database access as the legacy-defaults backfill; the two read filters stay until the drop. It needs a number if the maintainer wants it tracked
- **319** (108+) - `isVerified` and `verificationStatus` are two definitions of "verified seller", so a blocked seller still counts as Approved
 - **CLOSED by #634 `817ef842`** (merge pass 17:28; evidence in the rows file)
 - where: `apps/admin-service/src/controllers/admin/sellers.ts:97` (block sets `isVerified` false and leaves `verificationStatus` untouched); `apps/admin-service/src/controllers/admin/seller-retirement.ts:39-40` and `apps/admin-service/src/controllers/admin/verifications.ts:240` write both together, which is why the pair looks consistent in the review path
 - harm: admin compliance numbers and the review queue are wrong, and a seller sees "Approved" and "not verified" on the same screen and opens a ticket
 - fix: one definition: move both fields together in every path that changes either, or derive the badge from one of them and stop reading the other
 - test: block an Approved seller; assert the Approved count excludes them, or that `verificationStatus` moved
 - owner: `code` - the hygiene scope, after 313

- **320** (108+) - The seller dashboard's "active listings" counts Draft and Pending products, so it disagrees with what buyers can see
 - where: `apps/seller-service/src/utils/dashboardData.ts:196-201` (`withProductNotDeleted({ shopId, stock: { gt: 0 } })`), displayed as `activeListings` at `apps/seller-ui/src/shared/components/dashboard/MetricsOverview.tsx:58`; the storefront lists filter `status: "Active"` (`apps/product-service/src/controllers/product/listings.ts:34`, `:119`, `:195` and the rest)
 - harm: the seller sees 12 active listings and buyers see 8, and a draft the seller thinks is live is invisible
 - fix: use the storefront's definition, or label the figure for what it counts - one of the two, not both
 - test: shop with 2 Active and 1 Draft, all with stock; assert `activeListings === 2`
 - owner: `code` - the seller-ui scope, after #595 - it owns the dashboard surface

- **321** (108+) - The product's star average and the "(N customer reviews)" beside it are computed over different sets
 - **CLOSED by #631 `bb75280e`** (merge pass 17:28; evidence in the rows file)
 - where: `products.ratings` is written by `packages/libs/ratings/standing-reviews.ts:103-115`, the average over reviews whose buyer's order still stands (`PUBLIC_REVIEW_WHERE`, `:64`); the count on the product page is `reviewsData.length` over the public review list (`apps/user-ui/src/shared/modules/product/product-details.page.tsx:81`, `:318-319`), which is every public review regardless of whether the order still stands
 - harm: "4.5 (12 customer reviews)" where 4.5 is the average of 3: a buyer reads a rating that does not describe the list, and a seller sees reviews that look counted and are not
 - fix: compute the count from the same set the average uses, or show both figures labelled - the count must come from `PUBLIC_REVIEW_WHERE` if the average does
 - test: product with one standing 5-star review and two non-standing 1-star reviews; assert the displayed count and the average come from the same set (today 5.0 with 3)
 - owner: `code` - the hygiene scope, after 319 - the shared ratings library (Also in the audit, smaller and the same class: `apps/seller-service/src/controllers/seller/analytics.ts:33` counts shop reviews with no public filter. The seller dashboard does not call it today, so it is a live discrepancy only for whoever calls it next - recorded here rather than as its own row.)

- **322** (108+) - Nothing pins the CSRF wrapper on the refresh POST, so a merge can drop it and every session dies fifteen minutes later
 - where: reported by the security review from #595 and #596: the refresh route carries `anyCsrf`, so a refresh POST with no header answers 403; #596 wraps that POST in `withCsrfRetry` in the three `axiosInstance` files (5 references each at #596's head `39317858`) while #595 rewrites the same block with 0, so whichever merges second conflicts there. **At master `613656e7` the symbol exists in none of the three files** - both PRs are still open - so this row's evidence is branch state, not master
 - harm: every refresh answers 403, the client shows "Reload the page to continue" forever, and every signed-in user is stuck - total rather than partial
 - fix: a flow that refreshes with no CSRF token and expects the 403, so the wrapper is pinned by behaviour rather than by the merge being careful
 - test: the flow above: a session with no CSRF header refreshes, gets 403, and a session with one refreshes successfully
 - owner: `code` - whoever lands the second of #595 and #596 - the files are the chatting-service scope's and the seller-ui scope's (The maintainer's sequencing: **#596 merges before #595**, so this row's window closes as soon as the flow exists.)

- **323** (108+) - A 403 from the CSRF guard renders differently per app: user-ui rejects with the original 401, seller and admin reject with the refresh error
 - where: reported by the security review as pre-existing, not caused by #595 or #596; only user-ui was fixed. The three interceptors are `apps/user-ui/src/utils/axiosInstance.ts`, `apps/seller-ui/src/utils/axiosInstance.tsx` and `apps/admin-ui/src/utils/axiosInstance.tsx`
 - harm: a seller or admin page that switches on status sees a 403 and may render "forbidden" where the buyer flow renders "sign in"
 - fix: one rejection shape across the three interceptors, with a comment saying which error the caller sees and why
 - test: a 403 on a guarded write in each app renders the same message
 - owner: `code` - `code`, unowned; it sits with whichever scope next touches those three files

- **324** (108+) - Cancelling a cash-on-delivery order writes a refund owed for money nobody ever collected, so the refund queue gets a row with no payment intent behind it
 - **CLOSED by #606 `7b8a8a5f`** (merge pass 17:10; evidence in the rows file)
 - where: the cancel transaction in `apps/order-service/src/controllers/order/orders.ts` writes `refundStatus: "pending"` (`:2900`) and `refundOwedMinor` (`:2378`, `:2530` - the two branches), the amount being the order total minus anything already refunded, in the same update for both branches. A COD order can only be cancelled while it is still `Pending`, before anything was collected. The cart's promise is `apps/user-ui/src/app/(routes)/cart/page.tsx:801` ("if requested within 14 days of purchase")
 - harm: an admin processing the queue would be paying out a refund for a payment that does not exist, and the cart tells a COD buyer about a refund process that cannot apply to them
 - fix: the cancel path has to know whether anything was collected - the payment method and the payment status are both on the order - and either write no refund fields for an uncollected COD cancel or write them with an explicit "nothing to refund" state; and the 14-day sentence should be scoped to card payments until a cash process exists
 - test: cancel a `Pending` COD order and assert the refund queue is unchanged and no `refundOwedMinor` is written; at master it writes the full total. **Needs a database**
 - owner: `code` - the orders scope - its file, and it belongs in the money bucket with 270 and 242 rather than at the back (The maintainer's register note: the wording fix is **not** a separate row - it closes when 324 does.)

 - **ASSIGNED 2026-12-06 16:07 to the payment.ts scope, first in its queue**
- **325** (108+) - Cash on delivery is a runtime switch the client never reads, so a deploy with `ENABLE_COD` off still advertises cash and offers a button the server refuses
 - where: `apps/order-service/src/controllers/order/checkout.ts:88-90` refuses a COD placement when `ENABLE_COD === "false"`; neither the user-ui checkout page nor the cart payment panel reads the flag. `CHECKOUT_PAYMENT_METHODS` does not exist at master `613656e7` - per the review it now lives in the shared package on #592's branch
 - harm: a buyer picks cash on a deploy that refuses it and gets an error at the last step
 - fix: let `CHECKOUT_PAYMENT_METHODS` take the flag instead of being a constant, so both surfaces stay honest on either deploy
 - test: with the flag off, the panel and the checkout button do not offer cash
 - owner: `code` - the hygiene scope, after #592

- **326** (108+) - Two of the three route classes in the CSRF work have no flow, and one is the state a dead session actually lands in
 - **CLOSED by #622 `9255cae4`** (merge pass 17:10; evidence in the rows file)
 - where: reported by the security review from #596: every flow in the suite exercises a guarded write that sends a token. Unexercised: (a) a guarded route with no verifiable refresh session, which answers 401 `SESSION_MISSING` and clears that role's access cookies - the state a revoked or expired refresh session lands in; (b) the `skipWhenNoSession` branch on refresh and both logouts, where a refresh with no refresh cookie must reach the handler's 400 and clear the dead cookie rather than 403
 - harm: a wrong `SESSION_MISSING` path or a wrong `skipWhenNoSession` branch would ship unseen and read to a user as a broken site
 - fix: one flow for (a) - log in, delete the refresh cookie, POST a guarded write, expect 401 with that code and the access cookie gone - and one for (b)
 - test: the two flows above fail on a branch that gets either wrong
 - owner: `code` - the security scope, as its own small PR

- **327** (108+) - The flow harness picks the first CSRF cookie present rather than the one matching the flow's role, so a jar holding two sessions sends the wrong token
 - **CLOSED by #622 `9255cae4`** (merge pass 17:10; evidence in the rows file)
 - where: reported by the security review from #596: `csrfFor(jar)` returns the first of the three CSRF cookies it finds. No current flow holds two sessions, so it is latent
 - harm: it will 403 and the failure will read as a CSRF bug rather than a harness bug
 - fix: match the cookie to the role the flow is acting as, or state the single-session assumption in a comment and assert it
 - test: a two-session jar sends the acting role's CSRF cookie
 - owner: `code` - the security scope, in the same PR as 326

- **328** (108+) - CodeQL flags 17 auth-service routes for missing rate limiting: twelve genuinely have none, five carry the repo's own limiter and are flagged because the query does not recognise it
 - **CLOSED by #637 `03beb08a` + #621 + #620** (merge pass 17:42; evidence in the rows file)
 - the twelve with no limiter, verified at `613656e7`: `add-address` (:72), `delete-address` (:73), `set-default-address` (:74), `edit-address` (:75), `create-shop` (:63), `create-stripe-link` (:64), `upload-user-image` (:82), `update-profile-picture` (:84), `update-profile-phone` (:85), `update-user-profile` (:86), `follow-shop` (:87), `unfollow-shop` (:88) - auth guards only
 - the five that already carry one: `refresh-token` (`refreshRateLimiter`,:56), `change-password` and `change-password-seller` (`changePasswordLimiter`,:76-77), `logout-user` and `logout-seller` (`logoutLimiter`,:80-81) - recognizer blindness, the same shape as 329
 - harm: the routes that create a shop, create a Stripe link, write addresses and upload images have no per-route limit; the gateway is the only limit
 - fix shape: per-route limiters from the repo's own package with numbers chosen per route; for the five already-limited routes, a dismissal that names the limiter, not a second limiter
 - test: each of the twelve refuses past its limit with the limiter's own error
 - owner: `code` - **unowned**, security bucket, its own PR rather than folded into a CSRF change

- **329** (108+) - Eight services are flagged for missing CSRF middleware, and the alerts are true of master: none of the eight mounts one
 - **Folded in 2026-12-06 16:55 (from a row opened and withdrawn as 351, number not reused): two more flagged lines, on application code and not fixtures.** `apps/chatting-service/src/main.ts:26` and `apps/recommendation-service/src/main.ts:23`, both `app.use(cookieParser())` at master `88452964`, carried from #605 as the missing-CSRF rule. Both services sit behind `checkInternalToken`, so they are internal rather than public. **The gate counts only alerts in a PR's diff, so an alert on a file the PR does not touch is listed and not counted - #621 merged green with these annotations in its check list. So the eight are not known debt on every PR; they are counted exactly when a PR touches one of those eight `main.ts` files, and silent otherwise. That is what 299 will do: it edits all seven, so 299 is the PR that hits the wall. These are the application, not fixtures: fix them, do not dismiss them.** Same mechanism as 299, one design. Owner: the security scope. Provenance: the security scope read the annotation (reported in review 2026-12-06 16:57, not re-read by me); it is the CSRF rule, so the fold stands.
 - **Confirmed by the security scope, 2026-12-06 16:57 (reported in review):** the annotation's own title is "Missing CSRF middleware" and it appears exactly eight times, one per service `main.ts` at its `cookieParser` line: admin-service:39, auth-service:57, blog-service:48, chatting-service:26, order-service:64, product-service:44, recommendation-service:23, seller-service:35. No query id is readable: the alerts endpoint refuses the token, so the row carries the title only. **The split that changes the work:** auth-service:57 is flagged although 297 mounted the check on all seventeen of its routes. That is recognizer blindness (CodeQL sees the app-level `cookieParser` and cannot see per-route middleware), so its resolution is a dismissal naming the mounts, not a code change. The other seven are 299. **Nobody should "fix" auth-service; it is already fixed.** Dismissals are held by the repository owner and will not happen tonight; they come as one bulk request after 299 lands. Until then the eight are carried debt, and the merge call is the maintainer's when they are the only thing red and master carries the same alerts at the same lines.
 - confirmed at `613656e7`: no `csrf` reference in the `main.ts` of auth, admin, blog, chatting, order, product, recommendation or seller - the middleware exists in `packages/middleware` and is mounted nowhere yet
 - harm: none new - the same gap 297 and 299 describe, now counted per service. CodeQL's query will never recognise the custom middleware, so each alert stays open until the mechanism is mounted and then dismissed with a justification naming the control
 - fix: 299 is the fix; this row records the count and the evidence so nobody dismisses the seven as false positives
 - test: the same as 299's - a cookie-authenticated write from a sibling origin is refused in each service
 - owner: `code` / security - same as 299

- **330** (108+) - The session-release fallback in the replaced-session path has no test, so deleting it would pass the whole suite - and the gate behind it will be wrong the moment the deferred operator cancel ships
 - measured by the security review from #579 at `0f8c1db3`: disabling the fallback (`if (false)`) still passes all 37 cases. The control test does not exercise it - its old session holds a `product-a` row and `transferHeldRows` returns it inside the new session's transaction, so the assertion holds with the fallback dead
 - harm: the branch for a pre-table session with no reservation rows and no orders is unverified; if no pre-table sessions remain, deleting it is cleaner than keeping an untested release
 - **forward risk:** the gate infers "units already back" from "the order left `pending_payment`"; the deferred operator cancel of a `pending_payment`/`abandoned` order breaks that - a cancelled order is not in `replacedOrders` while its units are back, so the fallback releases twice. The predicate then has to be "no order in any status" or read the reservation table
 - fix: one case with an empty reservation table and no order where the release lands on the product aggregate - or delete the branch and say why
 - owner: `code` - the orders scope

- **331** (108+) - Drop the four unimplemented chat fields from the live database - and do not let the drop take the two `isGroup` read filters with it
 - fields: `participant.muted`, `participant.joinedAt`, `conversationGroup.isGroup`, `followers.isActive` (`prisma/schema.prisma:626`, `:655`, `:675`)
 - **must stay until the drop runs:** the two filters on `conversationGroup.isGroup` - `chatting.ts:49` (existing-pair check before a conversation is created) and `:88` (duplicate-twin check after), mirrored by the e2e count at `flows.mjs:2294`. They are the only thing that tells a pair conversation from a group, and dropping the field breaks them at compile time, so the drop and the filters move in one release - the filters are not deleted first
 - **blocked on live-database access, same as 310.** Precondition: an Atlas snapshot or `mongodump` before the drop; it is irreversible and no code path restores the data
 - fix: with the snapshot in hand, remove the four fields and the two filters (or rewrite them) plus the e2e count in one commit, run the migration on the restored copy first, then live
 - owner: the chatting-service scope; the `followers.isActive` quarter follows whatever owner the maintainer set in 318

- **332** (108+) - CodeQL's `js/missing-rate-limiting` does not see the repo's limiters in any form the code writes them, and two source comments assert the opposite
 - **code landed #620 `88452964`, effect unconfirmed, held** (merge pass 17:10)
 - **cause verified (run on #599 head `cf309d16`):** annotations at `:221` and `:317` on routes carrying inline `expressRateLimit({...})` at `:222` and `:319` - the inline literal does not satisfy the query
 - **fact: both import forms fail** - the default import written inline (master `:41`, routes `:173`, `:225`, `:249`) and the aliased named export (`:49` on `cf309d16`) are both annotated, so no import change closes this
 - surface: master `order.routes.ts` inline literals on the default import (`:41`, routes `:173`, `:225`, `:249`); name-registered limiters (`:65`, `:104`, `:294` and 21 registrations); `createRateLimiter` wrappers in order-service (`middleware/rateLimiter.ts:66`), blog-service (`:23`), product-service (`:28`), api-gateway (`:7`); and #599's aliased named export (`:49`) - all invisible
 - **two comments are now false and are part of the fix:** master `order.routes.ts:163-168` and #599's import comment at `:44-48`
 - fix: a CodeQL model pack in `.github/codeql/extensions` (MaD row or query extension) for `createRateLimiter` and the literal `rateLimit({...})`, or a shape the query resolves (needs the query's model read first)
 - acceptance: no missing-rate-limiting annotations on those routes, with no dismissals
 - **cheap first step before the model pack (15:48):** throwaway branch, scratch route registering `rateLimit({ windowMs, limit })` from the default import, no custom store, no wrapper, one CodeQL run - clears means the store or wrapper is the variable and the fix is local; flags means the query sees nothing in this repo and the model pack is the only path
 - **held, out of the dispatchable count (15:48).** While held, merges carry the annotation as known debt with this row's reference - the basis #596 merged on, with nothing dismissed
 - owner: the tooling owner (327); wrapper change to the orders scope if needed
- **333** (108+) - CodeQL does not run on the default branch, so findings live only inside PRs and nothing accumulates against master
 - verified: no CodeQL workflow and no CodeQL config in the repo at `5864de4f` (`.github/workflows/` has ci, e2e, ui-e2e only) - it is GitHub's default setup, configured in repository settings
 - reported in review from the GitHub UI: no CodeQL check run on master `5864de4f`. The "Only in Pull Request" label on the #599 alerts is weaker evidence than it looks - it means the finding is not on the default branch, which is what a PR-introduced finding looks like anyway
 - **parked, not dispatchable (15:46), no owner until the observation exists:** when #599 merges the watcher reports the CodeQL check-run state on the merge commit - a check run there means default setup does scan master and this collapses to a settings observation; no check run on a fresh master SHA means the row stands as a settings action for the maintainer
 - fix: enable default setup for the default branch plus a weekly schedule, or add a workflow with `on: push: branches: [master]` and `schedule`
 - acceptance: a push to master produces a CodeQL analysis and the default-branch alerts page lists findings for master
 - owner: repository settings, an admin action - the maintainer's call; tooling owner writes the workflow if needed

- **334** (108+) - The route-guard checker rejects a correct rate-limiter registration by name, and its own allowlist has a case hole
 - **CLOSED by #603 `d12724aa`** (merge pass 17:10; evidence in the rows file)
 - **measured:** `node scripts/check-route-guards.js` in a worktree at #599 head `cf309d16` prints two violations, `order.routes.ts:218` and `:314`: "carries expressRateLimit, which is neither a known guard nor a known helper"; master `5864de4f` prints ok with 269 handlers
 - root cause: `scripts/check-route-guards.js:85-86` knows a helper by regex, and `expressRateLimit` matches none of its alternatives (capital `R`, no `er`, so `RateLimiter` misses; `rateLimit` is case-sensitive, so it misses). `NON_GUARD_NAMES` at `:95` does not list it either; classification at `:524-525`, violation at `:892-897`
 - harm: refuses correct middleware - it turned #599 red and cost the scope a cycle reverting a valid registration, and it pushes implementers to name limiters for the regex
 - fix: add `RateLimit` to the regex or make the pattern case-insensitive, plus a fixture under `tests/unit/fixtures/route-guards/` carrying `expressRateLimit({...})` that must pass
 - test: new fixture case in `tests/unit/route-guards.spec.ts`, and the checker clean on a tree carrying #599's two routes
 - owner: **dispatched 2026-12-06 15:49 to the route-guard scope** - run right after #599 merges and ahead of row 289; assigned, so not in the free-dispatch count

- **335** (108+) - The CI workflow actions still target Node.js 20, which GitHub is forcing onto Node.js 24
 - pins at master: `actions/checkout@v4` (`ci.yml:33`, `e2e.yml:89`, `ui-e2e.yml:86`), `actions/setup-node@v4` (`ci.yml:45`, `e2e.yml:90`, `ui-e2e.yml:87`), plus `actions/upload-artifact@v4` (`e2e.yml:189`, `ui-e2e.yml:188`) and `nrwl/nx-set-shas@v4` (`ci.yml:167`)
 - reported in review from the run annotation on 47656718047: checkout@v4 and setup-node@v4 target Node.js 20, deprecated and being forced onto 24
 - harm: when the shim goes, CI stops - which stops the route-guard spec, the CodeQL job and the e2e suites
 - fix: move each pin to the release declaring Node.js 24 in its own `action.yml`, checking each action's repo rather than assuming a major; all three workflow files
 - acceptance: a run of each workflow shows no Node.js 20 deprecation annotation
 - owner: the tooling owner (327). **Recorded, not dispatched (15:48)**

- **336** (108+) - `shop-filters.ts` still says `{ not: true }` matches a row written before the column existed, in the same commit whose other file measured that it does not
 - where: `apps/seller-service/src/utils/shop-filters.ts:13-18`, docstring above `shopsToProcessWhere`
 - the correction is in the same commit `94ac8dec`: `packages/libs/mongo/unset.ts:39-45` measured that Prisma's `{ not: true }` returns 1 of 3 raw rows where Mongo's `$ne: true` returns 2 - it is not an absent-field test, and an earlier comment claiming otherwise "is the sentence a reader would have trusted"
 - harm: the next scope reads the purge job's own clause, believes absent rows are covered, and never asks for the backfill - the exact failure the six data-blocked rows exist to prevent
 - fix: comment only - say what `unset.ts` measured, that `{ not: true }` is the safe direction for the purge but not an absent-field test, and that legacy seller rows need the backfill
 - owner: the hygiene scope; no sequencing, can go before or after the backfill. Cross-refs 247

- **337** (108+) - Seven specs read the working tree and none skips gitignored build output, so a stale local build goes red on something CI cannot see (widened from the access-cookie instance on the instruction)
 - occurrences 2026-12-06: the access-cookie top-level accounting (`tests/unit/access-cookie-names-guard.spec.ts:203-218`, ignores its own `SKIP_DIRS`) and the cleanup source-scan guards on a stale `apps/order-service/dist/main.js` (`tests/unit/cleanup-abandoned-callers.spec.ts:22-40`, no skip list)
 - measured: `cleanup-abandoned-callers.spec.ts:29`, `closed-account-order-reads.spec.ts:200`, `product-deleted-filter.spec.ts:40`, `sale-order-figures.spec.ts:94`, `seller-not-deleted-absent.spec.ts:137`, `express4-compat-wiring.spec.ts:11` all recurse with no skip; `route-order.spec.ts:10-13` lists one level only; `token-version-bump-paired.spec.ts:18` is the one that gets it right
 - rule: a guard that reads the working tree must not depend on what a local build left in it
 - fix: one shared tree-walk helper in `tests/unit/` skipping `node_modules`, `dist`, `build`, `out`, `.next`, `.nx`, `coverage`, `.turbo`, `.git`, `tmp`, with a case over a temporary tree containing a `dist/`; point the six walkers and the access-cookie accounting at it
 - acceptance: every walker ignores gitignored build output, the helper's own case passes, real-tree runs stay green
 - owner: the hygiene scope; low priority, not ahead of money or security. Related: 334
- **338** (108+) - The route-guard checker's helper allowlist is unanchored, so a middleware named `rateLimitBypass` counts as a known limiter while nothing limits it
 - where: `scripts/check-route-guards.js:524-526`, with `NON_GUARD` at `:85-86` tested against the bare name with no anchoring
 - **measured in node:** the filter returns `[]` (known helper) for `rateLimitBypass`, `limitless`, `cacheBuster`, `noLimiterAtAll`; returns the name for `expressRateLimit`
 - harm: the gate accepts a name that only looks like a control. No route carries such a name today; the names it accepts now are all real controls
 - fix: anchor to whole-name matches (explicit set or both-ends pattern), then re-check every name the regex covers today. Build on #603's head `39076527`, which already has the exact-name set for `expressRateLimit`
 - acceptance: `rateLimitBypass` fixture → `unknown-middleware`; real limiter names still pass; real tree stays `269 handlers read, 60 public entries, ok`
 - owner: the tooling owner (327, 332, 334). #603 deliberately left this alone

- **339** (108+) - The CSRF client prefers its own app's token by presence rather than validity, so one stale cookie can cost a request a fallback token would have carried
 - where, at #596 `96618e6b`: `packages/libs/auth/csrf-client.ts` - `readCsrfToken` returns the own-role cookie if it exists, before walking other roles; `withCsrfRetry` re-reads through the same path, so the retry sends the same stale value
 - sequence: stale own token + only another app's session presented → 403 sets the presented session's token → retry prefers the stale own value again → the request fails twice
 - **narrow, not a regression (the review's terms):** csrf and refresh cookies clear together and share a 7-day maxAge; before #596 that request sent no token at all
 - fix, keeping one retry: on the retry send a token not already refused, or re-read only the cookie the 403 set
 - test: `tests/unit/csrf-client.spec.ts` case - own-role token stale, another app's session the only one presented, request succeeds on retry
 - owner: the auth scope who owns the CSRF client, after #596 merges

- **340** (108+) - The seller inbox still pages by offset, so a message arriving between two page requests can be skipped with nothing failing - the buyer half was fixed in #600 and this was not
 - where, at `672fab2c`: `apps/chatting-service/src/controllers/chatting.ts:457-464` - deterministic `orderBy` tiebreaker (added by #600) but still `skip: (page - 1) * pageSize`
 - what is done: the same-millisecond tie is fixed; what remains: the offset window shifts when a message arrives mid-page, so a row lands on neither page, with nothing thrown and nothing logged
 - the code says so at `:461-463` - seller keyset means its client sending a cursor, "its own change and its own row". This is that row
 - fix: mirror the buyer read - `(createdAt, id)` cursor, strictly older than the last row, `nextCursor` returned, page number only as fallback
 - test: seller equivalent of the buyer case - seed 11, fetch page one, insert one, fetch page two, every seeded id appears exactly once; fails on offset, passes on cursor
 - owner: the chatting-service scope, same service as 307

- **341** (108+) - The seller inbox never scrolls to a message that arrives: its scroll effect is keyed on the draft string, so it fires when the reader types and not when a message lands
 - where, at `672fab2c`: `apps/seller-ui/src/app/(routes)/dashboard/inbox/page.tsx:174-178` - deps `[conversationId, message.length]`, where `message` is the draft (`useState("")` at `:82`); the body reads `messages`
 - harm: an incoming message while the seller is at the bottom does not move the list - the new row sits below the fold with nothing saying so, and the seller replies to the wrong thing
 - the buyer page already does it: socket handler calls `scrollToBottom()` on an arrival (`user-ui/.../inbox/page.tsx:321`, effect at `:485`)
 - fix: depend on `messages.length`, and gate the scroll on the reader being at the bottom - scrolling a paged-back reader is worse than not scrolling
 - test: arriving message while at the bottom moves the list; while paged back leaves the position alone
 - owner: the seller-ui scope, at the end of its own queue (assigned 2026-12-06 16:07). **Not 340** - that is the seller thread read's paging window; this is the page's scroll effect

- **342** (108+) - The role dropdown in the users Edit modal has no label, so the only clue to what it sets is the option text
 - where: the Edit modal in `apps/admin-ui/src/app/dashboard/users/page.tsx` (role state at `:162`); review's screenshot `r591-modal-accept.png` at `6fb5b29a`. Pin the `<select>` line from that ref
 - harm: an admin changing a role has to infer what the control does - the one control on the screen that changes what an account can do
 - fix: a visible `<label>` bound with `htmlFor`/`id`, matching the modal's other fields; same treatment wherever the modal is reused
 - test: `getByLabelText` finds the role select (fails today)
 - owner: the admin-ui scope

- **343** (108+) - Deleting a message above the buyer's viewport shrinks the list with no compensation, so a reader who paged back jumps up by that row's height
 - where, at `672fab2c`: `apps/user-ui/src/app/(routes)/inbox/page.tsx` - delete handler `:244`, alert `:251`, `scrollAnchorRef` `:48`, rendered `:930`, scrolled `:544`
 - what it does wrong: the anchor is the first row in the list, not the first row in the viewport, so removing a row above the viewport shifts the content up by its height
 - fix: anchor on the first row in the viewport - capture it and its offset before the delete, restore after
 - test: scrollable thread, delete a row above the viewport, topmost visible row unchanged
 - owner: the chatting-service scope; recorded in #604's body (head `6036ccaa`) as its own row

- **344** (108+) - What a demoted seller actually loses is unverified, and the seller prompt was carrying the claim anyway
 - **CLOSED by #630 `72590616`** (merge pass 17:10; evidence in the rows file)
 - establish, from the code: what a demote does to the `sellers` record, the shop and its visibility, the listings, and the session (`tokenVersion`, row 225)
 - then write the one sentence the prompt should carry, or confirm the current wording is the whole truth. The clause was added, unconfirmed, and is being removed - do not accept an unverified clause as done
 - the admin clause beside it shipped verified and tested; the two are not the same kind of sentence until this is answered
 - owner: the hygiene scope

- **345** (108+) - The footer's payment strip still tells a buyer PayPal is accepted, and the cart page says it in words - the same false claim 592 removed from the payment panel
 - **CLOSED by #609 `b4afc004`** (merge pass 17:10; evidence in the rows file)
 - where, at `672fab2c`: `Footer.tsx:197-204` renders one image `/assets/Footer/payments.png` (the six brands are pixels, not a list - there is no badge to delete) and `cart/page.tsx:796` says "We accept PayPal, Visa, Mastercard, Stripe, and Apple Pay."
 - checkout actually takes: card via Stripe (`create-payment-session` cart/page.tsx:397, `create-payment-intent` checkout/page.tsx:110) and COD (`confirm-cod-order` checkout/page.tsx:328). No PayPal integration anywhere, no separate Apple Pay one
 - establish first: which card brands this Stripe account surfaces, and whether the Payment Element shows wallets. PayPal is false in both places regardless
 - fix: one source of truth for payable methods, footer and cart sentence rendered from it; if the strip stays an image, the sentence must go and the image must match
 - acceptance: the strip lists only methods a buyer can pay with, with a test pinning it to the same source the checkout uses
 - owner: the user-ui scope, with the checkout list's shape agreed with 592's owner

- **346** (108+) - No new row may be written with a field absent that a read depends on - the rule the six void rows were really about
 - **CLOSED by #642 `783eae5f`** (merge pass 17:28; evidence in the rows file)
 - a schema default fills a row the schema writes, not one a raw insert or aggregation creates; `{ isDeleted: false }` and `{ isActive: true }` are equalities that match neither absent nor null
 - fix: one test that walks the schema and fails when a field used in a bare-equality `where` is optional, or when a model filtered that way has a create path that does not set it
 - test: fixture with optional `isDeleted` filtered by `{ isDeleted: false }` fails; required with `@default(false)` passes
 - owner: **the hygiene scope (assigned 16:33)**, with the orders scope on the lifecycle models

- **347** (108+) - There is no seed for an empty database, and the one thing it cannot do for itself is create the first admin
 - **PARTIAL: docs landed in #618 `35574bc4`; the DEPLOY.md check against the code is open** (merge pass 17:10; evidence in the rows file)
 - **no seed script:** no `prisma/seed*`, no `seed` in `package.json`, no nx seed target, nothing in `scripts/`
 - only self-seeding code: `apps/api-gateway/src/libs/initializeSiteConfig.ts:5-107` creates `site_config` (ten categories + subcategories), awaited at `main.ts:391` before the gateway listens
 - **what breaks:** no admin - every admin route is `isAuthenticated` + `isAdmin` (`admin.routes.ts:99`) and admins are created only from an admin-only endpoint (`admins.ts:21`, `:111`), so an empty database has no path to the first staff account; no seller verification, no category edit. `NEXT_PUBLIC_ADMIN_EMAIL` is a display string, not an account
 - empty-but-harmless: `sliders`, `Blog`, `discount_codes`, review tables. Payment config is env, not rows
 - **re-scoped 16:35:** Zeyad creates the first admin himself, so no script for that account. The exact path is in the row: `users.role = "admin"` (`UserRole` has only `user`/`admin`), `isBlocked: false`, `isDeleted: false`, `tokenVersion` untouched, then sign in at `POST /auth/login-admin` - the storefront login hard-codes role `user` (`user-auth.ts:303`). Registration creates the row only at OTP verification, so mail must work or the row is inserted with a bcrypt cost-10 hash
 - acceptance: empty database + documented steps → staff login works, category tree present, a seller can be verified; seed re-run does not duplicate
 - owner: **the lifecycle scope (assigned 16:33)**, with the auth owner on the account shape

### Block 7 - user-ui cart, checkout, contact, route guards

All user-ui. **The cart's free-shipping banner belongs to row 14 and the lifecycle scope** - a scope on this block must not touch that banner or the Shipping totals line. The lifecycle scope, who owns 14, is the one exception. 22's payment.ts half must not be edited here - it belongs to Block 2's file, so coordinate or leave the refusal alone.

- **29** (audit) - The cart advertises payment methods the shop cannot take, and the same panel promises return terms nothing enforces
 - where: `user-ui cart/page.tsx:837-846` renders `assets/AddToCart/payment-methods.webp` - which really shows PayPal, Mastercard, Visa, Mastercard, Stripe, Apple Pay and Google Pay - beside a sentence naming five brands. Checkout offers **only** Stripe card (`allowed_payment_method_types: ["card"]`, `payment.ts:322`) and cash on delivery, so PayPal, Apple Pay and Google Pay are advertised and do not exist. Same panel `:849-856` promises a 14-day refund and a money-back guarantee (row 219), and `:744` says "Your payment information is encrypted and secure" on a checkout that also takes cash
 - fix: **Remove the panel.** If anything stays: "Pay by card or cash on delivery" is the only claim the checkout backs, and the returns sentence has to match row 221's answer. Do not invent a 14-day rule to match the copy
 - owner: `code` (one edit, one PR)

- **22** (audit) - A multi-shop cart cannot pay by card, and there is no way to split it (the page's reason is now shown, so only the capability is left)
 - where: `payment.ts:193 (multi-shop refusal); checkout page.tsx:26,:176 now render the server reason`
 - fix: Split the cart, or offer a per-shop checkout from the payment step
 - owner: `code`

- **32** (audit) - Route protection is client-side and inconsistent, so a deep link either skips sign-in or loses its destination
 - where: `user-ui has no middleware.ts; guards live in client components`
 - fix: A server-side guard for order, checkout and compare
 - owner: `code`



### Block 8 - guard checker and catalogue limiters

scripts/check-route-guards.js and product-service; no overlap with the rest. The guard scope is on 140 and 150 plus the Express `trust proxy` configuration (row 210), and is researching a gateway-backed contact endpoint for 124.

- **158** (108+) - The route-guard checker fails open: an ALLOWED entry waives the guard its own reason claims
 - where: `scripts/check-route-guards.js:96 (ALLOWED), used at:581-583`
 - fix: Make an allowance expire or assert the guard it waives
 - owner: `code`

- **140** (108+) - **CLOSED by #528, `2a33495` (2026-12-06)** - the product-service limiters now key with `ipKeyGenerator` on a Redis store, and 140a/140b close with it. Rate limiting is not a control: catalogue limiters key on ip plus User-Agent
 - where: `product-service (no rateLimit( in src at 0888671 - re-measure before dispatch)`
 - fix: Key on the address alone
 - owner: `code`



### Block 9 - trust proxy across services (completes in #528)

- **210** (108+) - **CLOSED by #528, `2a33495` (2026-12-06)** - `trust proxy` is hardcoded in three services and absent in a fourth. **Completes inside #528, not a separate PR** - `ce0dd74` on the branch converts `auth-service:42` and `product-service:49`, adds `admin-service:32`, and `parseTrustProxy` refuses `TRUST_PROXY=true` at boot (`packages/utils/trust-proxy.ts:26-30`)
 - where: on master `auth-service main.ts:37` and `product-service main.ts:45` are still `app.set('trust proxy', 1)` and `admin-service` sets nothing; **order-service already uses `parseTrustProxy` at main.ts:48 (from #521)**. On #528 the three become `parseTrustProxy` at `auth-service:42`, `product-service:49`, `admin-service:32`
 - fix: **Import** `parseTrustProxy` from `@packages/utils/trust-proxy` (do not copy it), as order-service and the gateway already do, and decide per service whether it sits behind the gateway or is directly reachable. Done in #528 for all three
 - owner: `code` - **TAKEN: the route guard scope, landing inside #528**, not a separate PR. **Do not re-dispatch after #528 merges** - close it and 150 together. Verified on branch head `aea193c`: `ce0dd74` is the trust-proxy commit, `4c0d596` is the admin write limiter

- **294** (108+) - **CLOSED WHOLE - #544 `7e0de957` fixed the seller half, #593 `22f1b441` (2026-12-06) fixed the buyer half** - The inbox's paging state was one flag and one page number per component rather than per thread, so a thread opened after an older page was loaded asked for the wrong next page
 - buyer half verified at `76c44942`: `threadPaging: Record<string, { page: number; hasMore: boolean }>` (`apps/user-ui/src/app/(routes)/inbox/page.tsx:65-70`), `loadMoreMessages` reads `threadPaging[target]?.page ?? 1` (`:163`) and writes the thread's own entry back (`:180`), and the paging state is read per `conversationId` (`:68-70`)

### Block 10 - chat sockets, the two rows left

#520 and #523 are both merged (`43d93bc`, `503eab6`): 117, 121, 201 and 194 are closed and re-verified at `503eab6`. What is left on this surface is 204 and 152.

- **204** (108+) - The seller's inbox never refetches after a socket reconnect, so a flapped socket leaves a stale thread list and stale messages
 - **CLOSED by #544 `bc28839b` (2026-12-06 14:03):** the seller inbox refetches the open thread and the conversation list when a close this tab saw is followed by `wsReady` (`seller-ui/src/app/(routes)/dashboard/inbox/page.tsx:227-250`), and only when `page === 1`, so a reader who paged back keeps what they loaded. The reconnect banner says the thread may be stale.
 - where: `apps/seller-ui/src/app/(routes)/dashboard/inbox/page.tsx` has no `wsReady` watcher - its only invalidations are `:154` and `:176`; the buyer's reconnect path exists at `apps/user-ui/src/app/(routes)/inbox/page.tsx:294-321`. Re-verified at `503eab6`
 - fix: The same reconnect invalidation on the seller side, plus the marking-set drop so the open thread re-marks (the other half of 201)
 - owner: `code`

- **152** (audit) - **CLOSED by #541, `0551411` (2026-12-06)** - Chat live delivery and presence are in-process, so at two replicas a message to a user on the other replica logs "offline. Message queued" while they are online **Caveat: server mechanics; the row was in-process delivery and presence.**
 - where: `apps/chatting-service/src/websocket.ts:56` (`connectedUsers` is a process-local `Map`), read at `:59` and `:67`. Re-verified at `503eab6`
 - fix: Redis pub/sub for delivery and presence
 - owner: `code`

### Added at f8c602c

- **212** (108+) - **CLOSED WHOLE by #526 + #538 + #550 (2026-12-06)** - all four literals are gone: the charge reads `PLATFORM_FEE_RATE` (`payment.ts:32`), the seller page reads `platformFeeTotal` from the server summary and imports `platformFee`, and the admin page imports `platformFee` at `page.tsx:13`, uses it at `:294`; the header now says "Platform Fee" with no percentage. The 10% fee is a literal in three UI spots
 - where: `admin-ui dashboard/payments/page.tsx:293; seller-ui dashboard/payments/page.tsx:100,:117`
 - fix: Read the fee from the server - `PLATFORM_FEE_RATE` now exists at `payment.ts:32` on master (`ce03604`), so this is a wire-up rather than a constant to invent; sequence with row 16 (Block 4)
 - owner: `code` - **TAKEN: the same scope as #526, own PR**

- **213** (108+) - **CLOSED by #530, `1f403f83` (2026-12-06)** - the lifecycle sweep now asks `refundStateAtProvider` and writes `refunded` only on `succeeded` (`order-lifecycle.job.ts:990`, `:1001`), so a pending or requires_action refund is no longer told to the buyer as refunded. A pending or requires_action refund is told to the buyer as refunded and leaves the queue
 - where: `processRefund.ts:56-59,:196-203; order-lifecycle.job.ts:933-943`; no `refund.updated`/`refund.failed` handler
 - fix: In flight in a hygiene scope PR; do not dispatch
 - owner: `code` (taken)

- **214** (108+) - **CLOSED by #537, `f0446507` (2026-12-06)** - `create-payment-intent` and `create-payment-session` both carry `paymentRoutesRateLimiter` (`order.routes.ts:151-152`), built in-file with a `RedisRateLimitStore` and a per-account key at 20/min (`PAYMENT_ROUTES_LIMIT_MAX`, `:99-110`). Stale in this queue until now. No route-level limiter on create-payment-intent
 - where: `order.routes.ts:106`
 - fix: Mount a limiter, low priority
 - owner: `code`

### Added at `28515e19` - the displayed numbers batch (2026-12-06 12:45)

- **271** (108+) - The seller's Cart Abandonment Insights card decays into a 100% conversion claim: `analytics.ts:22-31` reads paid and abandoned orders with `isDeleted: false` and no date window, while `cleanupAbandonedOrders` (`order-lifecycle.job.ts:1247-1264`, `CLEANUP_AGE_DAYS = 30` at `:64`) soft-deletes abandoned orders past 30 days and says in its comment that it keeps them "for analytics". Abandoned history ages out, paid history does not, so per-product and overall conversion climb to 100% and `revenueLost` goes to $0.
 - **CLOSED by #587 `424d300e`** (merge report; the PR body states the `isDeleted: false` removal that let the cleanup job's retention stop capping the read). Post-state not re-read here.
 - where: `apps/order-service/src/controllers/order/analytics.ts:22-31,:43-69,:96,:101-112`
 - fix: Drop `isDeleted: false` from the two abandonment reads only; the endpoint is display-only, so say so in a comment. One PR with 272.
 - owner: `code`

- **272** (108+) - The admin Order Funnel counts only Paid and abandoned as checkouts started, so `Pending` (cash on delivery) and `pending_payment` (card in flight) are in no bucket at all and the conversion rate means "of the orders that already ended, how many were paid".
 - **CLOSED by #612 `1fba72ad`** (merge pass 17:10; evidence in the rows file)
 - where: `apps/order-service/src/controllers/order/analytics.ts:126-145,:214-224`; `packages/utils/order-status.ts:9-14`; card at `apps/admin-ui/src/app/dashboard/abandoned-carts/AbandonmentFunnel.tsx:110-160`
 - fix: A third "awaiting payment" bucket plus a heading that names its denominator. **Item 12 of the same batch (the soft-delete hole on this funnel) is withdrawn: the funnel's window and the sweep's cutoff are both 30 days, so the sweep can never remove a row the funnel would count.**
 - owner: `code`

- **273** (108+) - The admin Abandoned Cart Recovery page shows three populations as one screen: the page asks for `hours=0.1` (six minutes) while the mail job uses 24; the header total comes from the list query (no product or order filter) and the "Total Carts" card from `getAbandonedCarts` (Active, in stock, buyer has not ordered since); and "Emails Sent" is a lifetime `_sum.emailCount` over every row, so it exceeds "Total Carts".
 - **CLOSED by #612 `1fba72ad`** (merge pass 17:10; evidence in the rows file)
 - where: `apps/admin-ui/src/app/dashboard/abandoned-carts/page.tsx:68-85,:283-284,:307-308,:373`; `apps/product-service/src/controllers/abandoned-cart.ts:101-106`; `apps/product-service/src/services/abandoned-cart.service.ts:80-99,:174-196,:207-213,:367,:432-437,:438-471`
 - fix: One population for both numbers, `emailCount` scoped to the same window, and the threshold the recovery job actually uses (or a label that says six minutes).
 - owner: `code`

- **274** (108+) - **CLOSED by #567, `755eed19` (2026-12-06)** - Seller Top Selling Products counted abandoned, cancelled and `pending_payment` order lines as sold units and revenue
 - closed: the `order_items` read now carries `order: saleOrderWhere()` (`seller-service/src/utils/dashboardData.ts:561`), so the population is orders that took money, and the comment beside it says why. Row 260 (the client summing five rows under a Total label) stays open.
 - where: `apps/seller-service/src/utils/dashboardData.ts:529-590` (`:554-561` the unfiltered read, `:563-573` the sums, `:583-587` the slice)
 - fix: `order: { status: 'Paid', isDeleted: false }` on the line read, and a gross/net statement on the card (270). **Not a duplicate of 260:** 260 is the client summing the five returned products; this is the server summing the wrong population.
 - owner: `code`

- **275** (108+) - **CLOSED WHOLE - #594 `c9ec9a33` (the socket half) and #598 `5e32c4cf` (2026-12-06)** - The chat socket's only cookie reader spelled the access-cookie names out again
 - #598 moved the last two literal readers onto `ACCESS_COOKIE_BY_ROLE` (`logout-sessions.ts`, the logger's `admin-socket-auth.ts`) and added the guard the row asked for: a test that walks `apps`, `packages` and `scripts` and fails on a quoted access-cookie name anywhere but the map, naming file:line
 - nothing left open in this row
- **276** (108+) - The admin user list cannot show a user row written before `isDeleted` existed: `showDeleted ? { isDeleted: true }: { isDeleted: false }` at `apps/admin-service/src/controllers/admin/users.ts:18`, and neither branch matches a document that lacks the required field (measured and written down at `apps/order-service/src/jobs/lifecycle-alert-filters.ts:8-18`). The sellers half is the same line (`sellers.ts:19-20`) and is fixed in **#558, unmerged** - keep open, pointer to #558.
 - where: `apps/admin-service/src/controllers/admin/users.ts:17-18,:20-42`; `prisma/schema.prisma:55-56`
 - fix: A filter cannot repair it (`isSet` is refused on a required column). Add `users` and `sellers` to `scripts/backfill-legacy-defaults.mjs` targets and run it, or aggregate with `$ne: true`. Depends on 244's data half.
 - owner: `code`

 - **VOID 2026-12-06 16:29 - the database starts empty by decision (Zeyad: "هيبقا نضيف من الاول"); nothing to backfill. The class is row 346.**
- **278** (108+) - A login that passes its password check just before a password change and writes its refresh key just after the revoke scan keeps a session that outlives the change: `issueRefreshToken` writes the key unconditionally (`refresh-tokens.ts:21`) and `verifyRefreshToken` only checks that it exists (`:37-38`), so the refresh path mints with the account's current version for seven days. One request wide, needs the old password and an unobservable race, not urgent.
 - where: `apps/auth-service/src/controllers/auth/password.ts:203-216`; `apps/auth-service/src/utils/refresh-tokens.ts:14-23,:37-38,:69-86`; refresh handler `user-auth.ts:376-395`, `:441`
 - fix: Sign `tv` into the refresh token from the row the login already read and compare it with `account.tokenVersion` at refresh. **Both mechanisms named by the review already exist** - `tokenVersionGuard` (`token-version-guard.ts:16-22`) and `sessionsWereRevoked` (`session-revocation.ts:21-71`) - but neither covers a 7-day key: the marker's TTL is 15 minutes (`:17`). Sequence away from other auth-path work.
 - owner: `code`

- **279** (108+) - A stamped order has no queue. `needsReconciliationAt` is written in one place (`orders.ts:147-160`) and read in one - the single-order clear guard (`reconciliation.ts:85`) - and no `findMany` on it exists. The admin orders list carries the value (`getAdminOrders`, `orders.ts:2657`, `:2709` with `include`) but neither filters nor renders it; the refund queue filters refund money, not stamps (`orders.ts:2764-2778`); and the stamp notification links to `/dashboard/orders`, the list that cannot tell the row apart. Pre-existing, not caused by #559.
 - where: `apps/order-service/src/controllers/order/orders.ts:147-160,:176-186,:2657,:2709,:2753,:2764-2778`; `reconciliation.ts:85`; `apps/admin-ui/src/app/dashboard/orders/page.tsx`
 - fix: Cheapest - a `needsReconciliationAt` pill on the orders list plus `?reconciling=true` in the existing filter. Fuller - a small read-only queue endpoint beside the clear action. The clear already re-checks stock, so the write path does not move.
 - owner: `code` - **the lifecycle scope, after #577** (dispatched 2026-12-06 13:47). Best unowned money row: money already taken, the field is already in the admin response, the write path is untouched

- **280** (108+) - The checkout verify branch has no "you already paid" answer: `checkout/page.tsx:162-206` handles `checkout_session_gone`, `checkout_not_held` and 5xx only, so a buyer who reloads after paying reads "nothing has been charged" (master: the session key is deleted and the verify GET answers `checkout_session_gone`) or, once #554's `checkout_closed_with_order` exists, the generic "Something went wrong while preparing your payment." The intent branch three lines up already pushes `/order/<id>` from `details.orderId` - copy that.
 - **CLOSED by #563** - the verify catch routes the paid and closed answers: `checkout_session_gone` (`checkout/page.tsx:168`), `checkout_closed_with_order` with `router.push(/order/<id>)` (`:187-190`), and `payment_already_succeeded`/`payment_processing` with the same push (`:198-202`), falling to `setVerifyFailed` (`:211`) and only then `setError` (`:214`).
 - where: `apps/user-ui/src/app/(routes)/checkout/page.tsx:88,:126-137,:162-206`; `apps/order-service/src/controllers/order/payment.ts:1332-1335,:1338,:1348-1365`
 - fix: Add the already-paid branch to the verify catch, pushing `/order/<orderId>`; never say "nothing has been charged" to a buyer who paid. Copy and routing only.
 - owner: `code`

- **281** (108+) - Two checkout handlers answer about a session before checking it is the caller's: `confirmCashOnDelivery` returns `sendSessionGone` at `checkout.ts:104` before the ownership check at `:107-110`, and `createPaymentIntent` at `payment.ts:237` before `:241-243`. Today that is one bit (404 vs 403); once #554's `checkout_closed_with_order` looks the session's orders up by `sessionId` and returns an order id, the same pre-ownership answer says "this was paid" and names the order. Not a new hole - a 404 narrowed into a structured answer - and the payment scope is fixing it next.
 - **CLOSED by #563** - `sendSessionGone` now takes the caller's id and is called with `req.user.id` (`order-service/src/controllers/order/checkout.ts:107`) before the ownership check at `:110`, so a foreign session answers as the caller's own and no order id leaks.
 - where: `apps/order-service/src/controllers/order/checkout.ts:97-110`; `apps/order-service/src/controllers/order/payment.ts:101-106,:235-243`
 - fix: Scope the widened helper's order lookup by the caller's user id (keeps 404-for-missing, which the page keys on), or move the ownership check above the call at both sites.
 - owner: `code`
 - cross-reference: the same defect as audit row 107, so 278 is that row's remaining half. Report the two numbers together.

- **Already recorded, re-read at `28515e19` and updated in the rows file rather than renumbered:** the maintainer's item 15 is **109** (verifications `currentPage` frozen at 1, no setter, no pager - unchanged); item 16 is the products arm of **108** (the page now has a real pager, so what is left is that search and the category dropdown filter only the ten rows on screen); item 17 extends **268** (no pager on the sellers screen, so seller 21 onward cannot be blocked or deleted).
- **270 narrowed:** the paid-set cluster is three sites - the seller top-selling `order_items` query, admin user Total Spent and Orders Today - not "every Paid-sum". Abandoned orders are the only order soft-delete and were never Paid, and the storefront weekly-sales figure (`home.ts:205-222`) already filters Paid and is clean. 270's owner is `Zeyad`.

## Not code: design, Zeyad, settings, deferred
- **290** (108+) - Pre-deploy check, not a defect: `COOKIE_SAME_SITE` is unset everywhere the repo can see and its production value is unknown, while the CSRF answer for cookie auth depends on it
 - where: `.env.example` has it commented out; no compose file or workflow sets it. The control it stands in for is `SameSite=Lax`; the belt is the Origin backstop, a method allowlist that never looks at GET (`api-gateway/src/main.ts:107-115`, moving to `packages/middleware/origin-backstop.ts` with #569) and lets a no-Origin request through by design
 - if the answer is `none`, or the UIs and API are same-site siblings, `Lax` stops applying and the cookies lean entirely on the backstop; the follow-on is a decision about a CSRF token for cookie-authenticated writes (design, not a patch), which would also cover the state-changing GETs in 289
 - action: whoever owns the deploy environment confirms the value and the site layout. Not measurable from the repo and no CI job asserts it
 - owner: `settings` - not dispatchable as code

- **221** (108+) - The return window has four answers and the code enforces the shortest: buyer policy says 180 days, case eligibility gates at 30 days from the estimated delivery, `product.returnWindowDays` defaults to 14 with a helper nothing calls, and sellers are told to set their own window with no number
 - where: `policies/buyer-policy/page.tsx:233 (180 days); case-rules.ts:96-127 (30 days from estimatedDeliveryAt); prisma/schema.prisma:351 + case-rules.ts:47-54 (14, uncalled); policies/cases and buyer-policy (seller-set, no number)`
 - what it needs: **Zeyad decides which number is the real window, whether it runs from purchase or delivery, and whether a seller-set window overrides it.** Until then, editing 14, 30 or 180 is guessing which one is wrong. The 7/14/guarantee copy stays under row 29 in Block 7
 - owner: `Zeyad` (decision), then `code`

- **124** (108+) - The contact form's rate limit is per-process and keyed on a client-supplied value
 - where: `user-ui app/api/contact/route.ts:21-46 (rateLimited over an in-process map)`
 - what it needs: A design check before any PR. The row's own fix shape - a limiter keyed on the address the platform sees - is not reachable from the Next Fetch Request handler: there is no socket peer, so any header it reads is caller-controlled too. The guard scope's PR 2 no longer carries this row; they continue 140, 150 and the Express `trust proxy` work while researching a gateway-backed contact endpoint that would give the address a trustworthy source.
 - owner: `design`

- **11** (audit) - Seller-funded refunds can need escalation or reconciliation when the seller cannot cover them
 - where: `processRefund.ts:42-43 (reverse_transfer / refund_application_fee on a destination charge)`
 - scope: The platform account reports recovery of the user's zero-reserve, seller-funded refund policy. A platform-funded fallback is excluded, not awaiting a new funding decision. The hygiene developer is assessing existing escalation and reconciliation only. This is a dispatch-scope record, not an independent verification of the recovered policy or Stripe behaviour.
 - owner: `design` (existing-policy escalation/reconciliation review)

- **199** (108+) - **CLOSED at the stock-release half by #522 (`f8c602c`); the design question is the only thing left and it is not dispatchable work.** CLOSED at the stock-release half by #522 (`f8c602c`); kept here only for the remaining design question. Original: an abandoned order can still be paid after the sweep released its stock
 - where: `order-lifecycle.job.ts:359-361,:383,:136,:157; shared.ts:455-482; payment.ts:209-215`
 - what it needs: The fork: complete-and-oversell, or refuse to complete and flag. #522 takes the second path
 - owner: `design`

- **205** (108+) - A buyer whose payment lands on an abandoned order hears nothing at all
 - where: `orders.ts:132-190 (stamp, admin-only notification at:175-180); compare shared.ts:190,:229`
 - what it needs: A buyer-facing message from the same branch that stamps the order. **Zeyad's copy decision, not code.** #522 made it more common, not rarer: every paid order whose stock was released now strands silently
 - owner: `Zeyad`

- **197** (108+) - Master has no branch protection and no required status checks; the only ruleset is disabled
 - where: `GitHub API: branches/master protection.enabled: false, rulesets dght id 7493064 enforcement: disabled`
 - what it needs: Enable protection requiring CI; re-enable or delete the ruleset
 - owner: `settings`

- **166** (108+) - The global maxUses cap is still a count query and still races
 - where: `shared.ts:383-389 (usedCount >= maxUses after a read)`
 - what it needs: Deferred by the row itself, after row 101
 - owner: `deferred`


## Re-measure before dispatch - do not hand these out as written

- **277** (108+) - If a sellers row lacks `isDeleted`/`isBlocked`, `visibleShopIds()` drops it and the whole shop vanishes from home, listings and reviews (`shop-visibility.ts:13-17`, `:17`). Conditional: the recorded measurement was three rows in `users`, nobody has counted `sellers`. Also corrects `unset.ts:28-30`, which says `{ not: true }` is correct for required `isDeleted`.
 - where: `apps/product-service/src/utils/shop-visibility.ts:13-17`; `apps/order-service/src/jobs/lifecycle-alert-filters.ts:8-18`; `packages/libs/mongo/unset.ts:28-30`
 - what it needs: One count - sellers rows with either field absent. Clean means withdraw the row and fix the docstring; dirty means the public catalogue has a hole and it goes with 276's backfill.
 - owner: `code`

 - **VOID 2026-12-06 16:29 - the database starts empty by decision (Zeyad: "هيبقا نضيف من الاول"); nothing to backfill. The class is row 346.**
- **25** (audit) - The refund promise differs on every page and no page can honour any of them
 - where: `buyer-policy page rewritten (180-day window, Purchase Protection) - the row's original claim no longer matches what is there`
 - what it needs: Re-measure before dispatch: compare the policy pages against what the product can actually do
 - owner: `code`

- **138** (108+) - Any logged-in buyer can inflate a product's purchase count through the tracking route
 - where: `not located at 0888671 in order-service; find the /track route before dispatch`
 - what it needs: Re-measure before dispatch
 - owner: `code`


## Blocking, in one line each

- **#520 merged** (`43d93bc`), verified by fetched-master ancestry and code inspection: 117/121/201 closed; 114/152 remain open. Block 10 no longer waits on it.
- **#521 merged** (`79b8ac6`) and closed 191; 198 edits the same mount, so it goes with whatever touches main.ts next.
- **#522 merged** (`f8c602c`): Blocks 1 and 6 are unblocked; 199 closed on the stock-release half.
- **In flight, do not duplicate:** #524 (129), #528 (210, 150 and 140b - closes 210 and 150 together), #529 (184, 13, 14), #530 (236 plus the refund-state sweep), **#533 (206/215, head `636f078`)**, #535 (12 transition half, 232, 233), #536 (18), #537 (226, 227, 230, the display fee literal), #538 (16), #539 (17), #540 (104), #541 (152).
- **#525 closed less than its title suggested:** it did admin identity, the missing-image crash and the webhook-exemption comment. It did **not** add rate limiting to admin-service - `grep rateLimit apps/admin-service/src` still returns nothing, so row 150 is open - and it did not touch `trust proxy`, which order-service got from #521. Row 210 is one service of three.
- **#523** remains blocked at remote `f53c0a0` per the merge report; rebuilt local fixes are not shipped. Check controller overlap before starting Blocks 1, 2 and 3.
- **The guard scope's next PR** (not yet opened) takes row 210, `trust proxy` in auth-service, order-service, product-service and admin-service. It edits order-service main.ts, so sequence it with Block 9 rather than beside it.
- **124** is in no block: PR 2 dropped it. It waits on a design check, not on the guard scope's code.
- Everything else is free to start now.

## Environment notes (measured by the verification pass, 2026-12-06)

These explain reports you will see from developers; none of them is a repo defect.

- `npm ci` fails on ERESOLVE (`@nx/vite` peer against the pinned esbuild). CI runs `npm ci --legacy-peer-deps`.
- The sandbox image ships Node 22 while the repo pins 24, so postinstall dies on the engines check.
- npm 11 blocks install scripts, so `prisma generate` has to be run explicitly.
- The 7 `chat-bus-presence` failures every scope reports are exactly a missing `redis-server` binary and disappear when one is present. Environmental every time, never a regression.

- **348** (108+) - Card orders carrying platformFeeMinor 0 whose Stripe payment intent has a non-zero application_fee_amount are corrected from Stripe. This is the repair for a best-effort fee write that failed (row 15, #613). It matches on the order's paymentIntentId and writes the intent's fee, only where the order's stored fee is 0. Test: an order with fee 0 and an intent with application_fee_amount 2000 ends at 2000, and an order whose fee is already set is left alone. Severity: money, ledger. Owner: code.
 - owner: `code` - **the payment scope (assigned 2026-12-06 16:36)**; assigned, so not in the free-dispatch count

- **314 assigned 2026-12-06 16:38** to the payment scope, ahead of 260. Not blocked: 311's data half is void (the database starts empty). Assigned, so out of the free-dispatch count. Free money rows now: 279 only (lifecycle scope named after #577; free if that scope is busy with 347).

- **349** (108+) - netRevenueOf subtracts refundedMinor unconditionally, but refundRecord writes the whole order total into refundedMinor when a refund is only committed (pending, manual, manual_pending). So an order in the refund queue with a full refund pending reads zero revenue on the seller chart, the admin chart, the seller Total Revenue, the admin seller-detail total and admin Total Spent. netRevenueOf's docstring states the opposite of its behaviour, and net-revenue.spec only covers a partial pending refund. Second case: a row with refundUnattributedAt set keeps refundedMinor null and reads full revenue, the overstating direction. Fix: subtract only confirmed refunds, use refundOwedMinor where it is honest, correct the docstring, add the full-reservation and manual shapes. Severity: money, display. Introduced by #607 at 066b4168.
 - **CLOSED by #623 fix-forward** (merge pass 17:10; evidence in the rows file)
 - owner: `code` - **in flight, fixed forward** (regression from #607); money bucket, top

- **Dispatch 2026-12-06 16:42 :** **297 closed** by the security scope, `9023ee1c` (double-submit token on the 17 cookie-reading auth routes; reported in review, not yet re-read by me). **299 assigned to the security scope, with 329 riding.** **328 assigned to the route-guard scope.** All three leave the free-dispatch figure. **349** added at 16:41 (netRevenueOf regression from #607, being fixed forward). Next free row 350.

- **350** (108+) - Sellers can read the buyer's email, which is a way to take the sale off the platform. The seller order list returns it and the seller search matches on it, while the UI only ever printed the name. Zeyad decided sellers see the name and the shipping details they need to fulfil an order, never the email; admin keeps it. Where: `getSellerOrders` (`apps/order-service/src/controllers/order/orders.ts:1659`) selects the buyer with `orderBuyerSelect(true)` (`:1822`) and returns `pickBuyer(order.user, true)` (`:1842`), both built on `ORDER_BUYER_VIEW` which carries `email` (`:1961`); its search pushes a `user.email contains` arm at `:1728-1735`; and the seller search box placeholder advertises it (`apps/seller-ui/src/app/(routes)/dashboard/orders/page.tsx:233`, "Search orders by ID, buyer name, or email..."). Also check `:2766`/`:2785`, a second `orderBuyerSelect(false)` and `pickBuyer` use I have not traced to a route: if it is a seller route it needs the same change. Fix, one PR: drop `email` from the seller-facing buyer view (admin keeps its own projection, `orderAdminBuyerSelect`), remove the email arm from the seller search, and change the placeholder to name only. Test: a seller order list response has no `user.email`, and a search for a buyer's address finds nothing for the seller while the same search still finds it for admin. Severity: privacy and marketplace integrity, not UI. Owner: code, the hygiene scope (assigned 2026-12-06 16:50). Provenance: read in code at `58a9c2ff` by me; the decision is the maintainer's relay of Zeyad.
 - **CLOSED by #629 `614fcce8`** (merge pass 17:10; evidence in the rows file)
 - owner: `code` - the hygiene scope, assigned 16:50; out of the free-dispatch count
- **Register 16:52:** 260, 265, 212, 213, 269 closed and 248 a note, each verified at `7b8a8a5f` by the payment scope per the maintainer (full text in the rows file). 344's security half answered: it does not hold (see its row). Next free row 351.

- **Register 16:55:** 350's `:2766`/`:2785` pair traced - admin-only (`getRecentOrders`, `order.routes.ts:332`), so the PR needs a separate seller buyer view and must leave admin's email. 344's socket/chat paths read - closed, no hole (`verify-access-token.ts:117-124`, `websocket.ts:365-366`).


- **352** (108+) - Partial refund reserved under a non-`refunded` status still subtracts in `netRevenueOf`; no writer produces that shape today. Residue of 349 after #623. Severity: low, money display. Owner: unassigned. Provenance: the orders scope, reported in review; not re-read by me.
 - owner: see row

- **353** (108+) - The product page's review count and average come from standing reviews only, while the review list below shows every public review, including non-standing ones. A customer can read "5.0 (1 review)" and scroll into three reviews. **The question is not whether to limit the list but why a non-standing review is public at all.** Either non-standing means removed or not approved, so the list query is the defect and those reviews should not be visible, or it means something that legitimately shows, so the count must explain itself. One source of truth for what a customer sees; the scope writes down which case it is before changing either. Severity: marketplace integrity, customer-facing. Owner: the hygiene scope, after 319 and 346. Provenance: the maintainer's report; I have not read the code.
 - owner: see row

- **354** (108+) - A blocked seller's articles carry a visible note under the author's name saying she is banned. **Zeyad's ruling, in his terms:** the articles stay published, because readers come to our site and not to hers. It is a status on the author, not a warning on the article, and it must not unpublish or deindex anything. Recorded as his decision, not a judgement made in code. Severity: product/UX decision. Owner: the hygiene scope, after 319 and 346. Provenance: Zeyad's decision relayed in review; code not read. Related: 319.
 - owner: see row

- **355** (108+) - The admin order detail returns `user: null` for a closed buyer and the page must render it. Split from 283 on the instruction: it goes to the UI review, not the orders scope. Severity: low. Owner: UI lane (UI review). Provenance: the maintainer; not read by me.
 - owner: see row

- **Register 2026-12-06 17:08:** 349 closed (#623 fixed forward) with residue 352; 300 support half void; 311 no defect; 305 and 283 updated; 319 decision recorded; new 353, 354 (hygiene scope), 355 (UI lane). Next free row 356.

- **356** (108+) - **DECISION: what should the not-received gate be when no shop has committed to a delivery date?** Read at master `bb75280e`. `estimatedDeliveryAt` is read in five places and written nowhere: `apps/order-service/src/utils/case-rules.ts:72`, `:116`, `:122` and `apps/order-service/src/controllers/order/cases.ts:70`, `:154`; `estimatedDeliverySource` has no occurrence outside `prisma/schema.prisma:565-566`. So the field is always empty, and the code answers that with a fallback nobody chose: `caseUnlockAt` (`case-rules.ts:70-73`) takes `max(helpCreatedAt + CASE_UNLOCK_HOURS, due)` with `due` of 0 when there is no date, so a not-received case unlocks 48 hours after the buyer opens it, and the 30-day window (`:122-124`) is skipped because there is nothing to count from ('open rather than silently expired', per its own comment). **One precision on the framing:** the 48 hours run from when the case is opened, not from the order, so what the code allows is a not-received case on an order of any age, including one placed minutes ago, that unlocks two days later on every order in the system. **The question for the row is the policy, not how to populate the field:** what must be true of an order before a buyer can say it did not arrive, when no date was promised. Consider: a floor measured from the order or from shipment, a shop-set date as the only source of a due date, or an explicit default stated to the buyer. Severity: money exposure for sellers (a not-received case moves refunds) and a promise the product does not keep. Owner: Zeyad decides; then the lifecycle scope. Related: 315 (the same field, folded into 220 - that fold covers the email wording and the writer, not this gate), 220 (the confirmation email, which the lifecycle scope keeps honest: a date only when a shop sets one, the shop's name otherwise, no dispatch notice). Provenance: the lifecycle scope's report reported in review; the five read sites and the fallback arithmetic confirmed by me at `bb75280e`.
 - owner: `Zeyad` (decision), then the lifecycle scope

- **357** (108+) - **GUARD RAIL, not a defect: completion on signature plus session id is safe only while the intent amount and the orders' totals cannot diverge, and nothing enforces that.** Read at master `bb75280e`. The stripe webhook completes a session's orders through `completeOrders` (`apps/order-service/src/controllers/order/orders.ts:831`) once the signature verifies (`:287-294`) and the session id matches; it never compares the intent's `amount_received` with the orders' totals. `amount_received` is read at `:387`, `:473` and `:574` only to record what to refund or reconcile, not to decide completion. **Why it is safe today, as the money review states it (not re-derived by me):** `createPaymentIntent` sets the intent amount and the pending orders' totals from the same `resolveCartFromDb` call, and the reuse path updates them together. **What must stay true:** the intent's amount, in minor units, equals the sum of the session's orders' totals at the moment of completion, and the only way either changes is through that one function. **What breaks it:** partial capture, or a manual amount adjustment on the intent. The orders would complete `Paid` at their own totals and the difference would be recorded nowhere, which is a ledger hole with no alert. Whoever adds either must add the comparison first: refuse to complete, or record the difference and send it to the reconciliation queue. Test when someone does: an intent whose `amount_received` differs from the session total must not leave the orders `Paid` with the difference unrecorded. Severity: low today. Owner: unassigned. Provenance: the money review's audit reported in review; the missing comparison and the three `amount_received` read sites confirmed by me at `bb75280e`.
 - owner: `code` - unassigned, low


## Read and clean: the Stripe webhook (money review's audit, relayed 2026-12-06 17:14; not redone by me)
Recorded so the pass is not repeated. Findings, as the review reported them: the signature is verified over `rawBody` before anything else (the verification call is at `apps/order-service/src/controllers/order/orders.ts:287-294` at `bb75280e`, which I confirmed); the event is claimed with an atomic `SET... NX` and the claim's age decides the answer (`:309`, `claimValueFor`, `CLAIM_TTL_SECONDS`, row 235); metadata is refused before any query; the reconciliation queue outlives the 24-hour dedupe key. I confirmed the first two sites only; the last two are the review's. The one residue is the guard-rail row 357. Re-open this pass only if the webhook handler's structure changes.

- **358** (108+) - **DECIDED 2026-12-07 00:37 (Zeyad): no longer blocking - the seller's answer lands in the existing buyer-seller chat as a system line with a deep link; the work is row 484.** Was: DECISION BEFORE CODE: the seller's side of a help request does not exist.** From the orders scope's work on 316, reported in review. At master `bb75280e` `sellerNotifiedAt` and `sellerFirstReplyAt` appear only in `prisma/schema.prisma:896-897` (confirmed by me; the orders scope's 316 change is not on master yet, so `sellerNotifiedAt` has no writer there either). There is no seller route, no UI and no writer for `sellerFirstReplyAt`, so a seller cannot answer the thing that becomes a case against them, while a buyer's help request starts the seller's 48-hour window and the seller was never told it existed. It is a missing feature, not a missing write. **The question for the row:** where does the seller's answer land - on the order, in the chat, or in a case thread. Zeyad decides the surface, then a scope builds it. Severity: marketplace integrity and seller fairness, medium. Owner: Zeyad (decision), then a scope. Related: 316, 356 (the case windows). Provenance: the orders scope reported in review; the field-only-in-schema fact confirmed by me.
 - owner: `Zeyad` (decision), then a scope
- **359** (108+) - **Nothing reads `sellerNotifiedAt`, so a failed seller notification is never retried.** From the orders scope's work on 316, reported in review. If the notification write fails the field stays empty by design, which is honest, but no sweep acts on the empty stamp, so a seller who was never told is never told. Fix: a retry that acts on the empty stamp (a sweep over help requests with a null `sellerNotifiedAt` past a short age, send, stamp). Test: a help request whose notification failed gets one on the next sweep and is stamped, and one already stamped is left alone. Severity: low. Owner: the orders scope, after 316 lands (it writes the stamp). Provenance: the orders scope reported in review; not read by me beyond the schema.
 - owner: `code` - orders scope after 316

- **360** (108+) - **RACE, with the fix direction: `blockSeller` computes the new status from the row it read, and its write is conditional on nothing.** From the review on #634, reported in review. Read at master `817ef842`: `apps/admin-service/src/controllers/admin/sellers.ts:91` reads the seller, and the update's `where` is `{ id: sellerId }` alone (`:100`), writing `isBlocked: !seller.isBlocked` and the status pair derived from the stale read. An approve landing between that read and that write leaves `isVerified` false with `verificationStatus` Approved, the pair the row exists to keep in step. Two admins acting on one seller inside the same few milliseconds is the only way in. Fix: make the write conditional on the status it read (`where: { id, isBlocked: seller.isBlocked, verificationStatus: seller.verificationStatus }`, and treat a no-match as "changed, retry or refuse"), or do the read and the write in one transaction. Test: a seller whose status changes between the read and the write is refused or recomputed, never written with the stale pair. Severity: low. Owner: unassigned, needs one. Provenance: the review reported in review; the unconditional `where` confirmed by me at `817ef842`.
 - **CLOSED by `1797867b`** (merge pass 17:42; evidence in the rows file)
 - owner: `code` - unassigned, low

- **Register 17:23:** 353 carries its decision (label: verified purchases and total; list unchanged; both alternatives rejected). 346 carries the scan-limits sentence. 328 carries the /follow-shop experiment's end. Row 360 added. Next free row 361.

- **361** (108+) - **COVERAGE, not a bug: the admin product audit trail is unproven.** From the hygiene scope's measured pass, reported in review. `tests/unit/admin-product-moderation.spec.ts` mocks prisma with `products` only (`:4-9`). The delete, restore and update handlers call `writeAuditLog`, which does `db.audit_logs.create` (`packages/libs/audit/audit-log.ts:52` at master `5425fd21`; reported as `:51`) and swallows the failure by design (the catch at `:66-68`, best effort so the action is never a 500). The spec's assertions (status 200, `sendLog` called) pass whether or not the audit row is written, so deleting the audit write entirely leaves it green. Harm: nothing would notice the audit trail for admin product delete, restore and update disappearing. Fix: add `audit_logs` to the mock and assert `create` is called with the action, the admin and the product on each of the three handlers. The source behaviour is right. Severity: low. Owner: the hygiene scope, second. Provenance: the hygiene scope's measurement reported in review; the mock shape and the swallow confirmed by me at `5425fd21`.
 - owner: `code` - the hygiene scope, second
- **362** (108+) - **COVERAGE, not a bug: the coupon-claim release is unproven.** From the hygiene scope's measured pass, reported in review. `tests/unit/create-payment-session.spec.ts` mocks prisma without `coupon_claims`, so `releaseCouponClaim` throws on every path that calls it and the throw is caught and logged, and the flow continues (reported at `payment.ts:794-801`, `:1266`, `:1430`; at master `5425fd21` the calls are `:833`, `:1304` and `:1468`, so the file has moved and the numbers are as of that sha). Harm: if the release were never called, or called with the wrong session, the spec would not notice, and a claim that outlives its session holds a coupon code against the next buyer. Fix: add `coupon_claims` to the mock and assert the release is called with the session id the path owns, on each of the three paths. Severity: low, money-adjacent. Owner: the hygiene scope, first. Provenance: the hygiene scope reported in review; the three call sites confirmed by me at `5425fd21`.

**Method, so the figure is checkable (the hygiene scope's):** every money and product spec run with its prisma mock wrapped in a Proxy that throws on any model the mock does not define; 63 specs, 696 tests, green, with exactly two places where the throw was caught and logged instead of failing (this row and the audit row before it). The eight earlier candidates were noise: none touches the model its mock lacks.
 - owner: `code` - the hygiene scope, first
- **363** (108+) - **DECISION for Zeyad: orders have no human-readable reference.** The admin reconciliation queue and the admin order screens identify an order by the last six characters of its ObjectId (for example "e0f001"): hex, with 0 and O look-alikes, unsearchable from any search box in the admin, and impossible to read down a phone. The review confirmed `prisma/schema.prisma` has no `orderNumber`, `orderNo` or invoice field (confirmed by me at `5425fd21`: no match), so there is nothing human-readable to fall back on. **The decision:** add a short sequential human-readable order reference at creation, shown wherever an order is identified and searchable in the admin. It is a schema change plus a backfill shape, so it is Zeyad's call and not a scope's; a backfill is moot on the empty database, but the field must be written at every order-creation path. **Interim, shipping in #632 (reported, not read by me):** the tail plus the full id on hover, a copy control, and the order date in the row. Related: 355, 283 and the admin order surfaces, and the admin search that already accepts an id prefix (`orderIdSearchClause`). Severity: operational, a support and money-reconciliation cost. Owner: Zeyad (decision), then the lifecycle scope who owns creation. Provenance: the review's evidence reported in review.
 - owner: `Zeyad` (decision), then the lifecycle scope

- **Register 17:30:** 312 and 313 closed as not defects (required booleans with schema defaults, `isSet` would throw). Rows 361, 362 (coverage, hygiene scope: 362 first, 361 second) and 363 (Zeyad decision) added. Next free row 364.

- **364** (108+) - **The Stripe webhook completes orders from the intent metadata minted at session creation, without re-pricing and without re-checking personalization.** `orders.ts:338` completes on signature plus session id (cited as reported; the file moves, re-find it by `completeOrders`). The storefront check added in #644 covers the two re-price call sites (`checkout.ts:178`, `payment.ts:406`) but not the webhook. Harm: an intent minted before a seller made personalization required can still be paid and completed with nothing to make, and a price change in the window is not re-checked either. Owner: orders scope. Provenance: the verification pass's review of #644, reported in review; the webhook site confirmed by the verification pass, not by me. Related: 357 (the same completion has no amount comparison), 314 (the decided confirm-step refusal).
 - owner: see row

- **365** (108+) - **The seller dashboard counts Active listings without the shop-visibility condition the storefront applies, so a blocked shop still sees its listings as live while buyers see none.** Owner: seller-ui scope or hygiene scope. Provenance: the verification pass's review of #638, verified by them against the storefront's filters; reported in review; not read by me.
 - mechanism (displayed-numbers pass, `f8ce7e0a`): `seller-service/src/utils/dashboardData.ts:210-215` counts stock > 0 with no status and no shop filter; buyer reads require `status: "Active"` (`product-service/.../listings.ts:34`).
 - owner: see row

- **366** (108+) - **Review counts disagree across surfaces:** the product page now reads "1 verified purchase, 3 reviews in total" while the product card and grid still show the single standing number, so one product reads "(1)" in a grid and "3 reviews in total" on its page. Owner: hygiene scope, after 353. Provenance: the verification pass's review of #646, reported in review; not read by me.
 - owner: see row

- **367** (108+) - **DECISION for Zayad: the reconciliation queue's only action is "Complete order" and its rows say "refund or re-source it", but there is no refund action, and a stamped order cannot reach the refund queue at all.** `getRefundsNeedingAttention` selects on `refundStatus` manual/manual_pending plus stuck-pending, and `flagPaidOrdersWithoutStock` never writes `refundStatus`. A hand refund in Stripe then leaves the stamp in place, so the next admin can complete an order whose money is already back. **Interim guard:** a money-state refusal in the clear route, in flight. **The product question:** does this screen get a refund action, or does it point at the existing refund queue? Related: 206/215 (the clear action, closed by #533), 279 (the stamped-order queue). Provenance: the verification pass, confirmed against the two selects, reported in review; not re-read by me. **#632 is held from merge until the money-state guard lands.**
 - owner: see row

- **Register 17:41:** 206 CORRECTED - it is closed by #533, never assigned (my 17:08 dispatch note was an error and is struck in its row). Rows 364-367 added. 328 carries two preventive checker weaknesses and the apiLimiter correction. #632 is held on 367's guard. Next free row 368.

- **368** (108+) - **The user-ui `BlogAuthor` type promises an `email` the public blog payload never carries.** `apps/user-ui/src/hooks/useBlogs.ts:33-39` (as of master `f8ce7e0a`) declares `interface BlogAuthor { id; name; email: string; shop?: { avatar?: { url } } }` with `email` required. The scope reports neither public read returns it: `getAllPublishedBlogs` (`blog.ts:592-605` as reported) and `blogDetailInclude` (`:660-672`) select `id`, `name`, `isBlocked` and `shop.avatar.url` only (the `email: true` selects at `blog.ts:981-992` are other, non-public reads; I did not trace them). Nothing reads `author.email` today, which is why nothing has broken: the first component that renders it gets `undefined` while TypeScript says it is a string. Harm: a small lie in a type someone will read data out of. Fix: drop `email` from the type, and add it back only where a surface genuinely needs it. **Mirror image, same file, same class:** `shop?` is optional while both public selects always return the shop object, so the type understates, harmless today. Owner: the hygiene scope, small. Provenance: the hygiene scope, from the #656 work, reported in review; the type declaration confirmed by me, the selects not re-read. Related: 350 (the same instinct, an email in a view that did not need it) and 354.
 - owner: `code` - the hygiene scope, small. Next free row 369.

- **369** (108+) - **The help-request notification retry sweep has no backoff: a notice that fails permanently is counted, left unstamped, and retried every ten minutes forever.** From the orders scope, in #658's body, reported in review; not read by me. A permanent failure is a shop with no seller, a deleted address or a template error. For a cheap idempotent notice that is noise and not harm, which is why it does not block the PR. **Where:** `apps/order-service/src/utils/help-request-notify.ts` (`HELP_NOTIFY_RETRY_AFTER_MS`, `unnotifiedHelpRequestWhere`) and the sweep in `jobs/case-sweep.job.ts`: it picks up anything with no `sellerNotifiedAt` older than ten minutes, with no attempt counter, no growing age bound and no ceiling. **Fix:** a bounded retry - count attempts on the help request, or derive an age bound from `createdAt` against a per-attempt schedule - then stop after N and surface the request to an admin; a count of shops that keep failing shows a seller whose notifications are broken, so a permanently broken notice surfaces once instead of filling a job log. **Test:** a request that has failed N times leaves the query and is reported once, and a healthy one is untouched. Severity: low. Owner: the orders scope, small, after 359 lands (this row is the bound on 359's retry; he first numbered it 359a, which is retired: 369 is the row).
 - owner: `code` - orders scope after 359
 - cross-reference: the `order-recovery-emails` job has the same missing attempt cap and backoff (job-schedules pass, number lands with the findings); whoever fixes one sees the other.


## How work lands here: two traps that destroy work silently (the orders scope's, relayed 2026-12-06 17:47; not reproduced by me)
- `git rebase` hits the runtime guard that reads the checkout as the memory repository, so a rebase fails. The working path is `git checkout -B <branch> origin/master` followed by `git cherry-pick`.
- Deleting a stacked PR's base branch closes the stacked PR, and it cannot be retargeted afterwards. Merge the base first, retarget the stacked PR, then delete the base branch.


**Numbering check 2026-12-06 17:47 (against the rows file):** rows 340-369 each appear exactly once (351 withdrawn and not reused). **No block has been renumbered and the second audit's 20 unreviewed-services findings are not in these files at all: I was never sent them, so none was given a number.** When they arrive they take 370 onward, and the reviews' rows move, never the scopes'. Next free row: 370.


### Added at `d12724aa` - the second audit, the three services never opened (2026-12-06 17:48)

The second audit's 20 findings, read at `d12724aa`, not re-read by me except where a line says so. Numbered 370-387 from the file's order; the review's number is in brackets. **Ranking is the maintainer's at 17:47:** 376, 372, 380, 382, 383, 384 first, then the other twelve in file order. **None of these is dispatchable: every one is unassigned until the maintainer assigns it.** Two of the review's twenty are Zeyad questions, not rows - see "Waiting on Zeyad" below.

- **370** (108+) [review's 335] - **The score order is thrown away before the response.** `recommendProducts` sorts by score and takes ten (`apps/recommendation-service/src/services/recommendationService.ts:81-84`), then the controller re-reads those ids with `findMany({ where: { id: { in: recommendedIds } } })` and no `orderBy` (`controllers/recommendation.ts:87-90`), so the shelf comes back in whatever order the database returns; the cached branch has the same shape (`:53-57`), so the same ten can arrive in a different order before and after the three-hour window. **Class: silent wrong answer.** Harm: the best match can sit past the `slice(0, 8)` the homepage draws (`apps/user-ui/src/shared/components/homepage/RecommendedProducts.tsx:79`), so the one thing the service exists to compute never reaches the screen.
 - the recommendation-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **371** (108+) [review's 336] - **Nothing comes back when the computation yields nothing, while the same emptiness in the low-activity branch falls back to the newest products.** Cached ids that all went inactive return `[]` for up to three hours (`controllers/recommendation.ts:52-58`); `recommendProducts` returns `[]` when every candidate is filtered out (`services/recommendationService.ts:41`, `:60-65`); the low-activity branch instead answers with the ten newest (`controllers/recommendation.ts:60-68`). **Class: silent wrong answer.** Harm: a buyer who has interacted with everything on sale, or whose ten cached products were delisted, is shown "No recommendations yet / Browse and interact with products" (`RecommendedProducts.tsx:104-107`) - the app telling an engaged buyer they have not browsed.
 - the recommendation-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **372** (108+) [review's 337] - **The public shop-visibility rule is not applied in recommendation-service at all.** Every read filters products with `withProductNotDeleted({ status: "Active" })` only (`controllers/recommendation.ts:28`, `:54`, `:62`, `:71`, `:88`) and each response includes the `Shop` row (`:29`, `:55`, `:63`, `:89`); the product service filters the same catalog through `visibleShopIds` on every public listing (`apps/product-service/src/utils/shop-visibility.ts:20-45`, used at `controllers/product/home.ts:78,110,143`, `listings.ts:35,196,288,385`, `categories.ts:49,75`), which is verified, not blocked, not deleted (`packages/libs/mongo/unset.ts:60-71`). **Confirmed by me at `f8ce7e0a`:** the four `where` clauses carry no shop condition and every branch includes `Shop: true`. **Class: security.** Harm: a seller the platform blocked, or never verified, has their products and their shop's name and avatar served on a buyer's homepage that every other public surface hides; clicking through lands on a shop page that shows nothing. This is the row-161 class in the one service nobody had checked.
 - the recommendation-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **373** (108+) [review's 339] - **A read turns a good answer into a 500 when the analytics row is gone.** `prisma.userAnalytics.update` (`controllers/recommendation.ts:92-98`) runs after the payload is built and throws P2025 if the row was deleted between `findUnique` (`:19-22`) and the write. **Class: silent wrong answer.** Harm: the buyer gets an error for a shelf that was already computed; on the homepage that is the error branch with a Try Again button (`RecommendedProducts.tsx:60-69`).
 - the recommendation-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **374** (108+) [review's 340] - **"See More Recommendations" can never render.** It needs `products.length > 10` (`RecommendedProducts.tsx:84`) while the service returns at most ten (`services/recommendationService.ts:83`, and `take: 10` on both fallbacks at `controllers/recommendation.ts:31` and `:65`). **Class: cosmetic.** Harm: a dead control in the source that will read as a working feature to the next person.
 - the blog-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **375** (108+) [review's 341] - **The public comment count is capped at three.** `formatBlogResponse` sets `commentsCount: blog.comments?.length || 0` (`apps/blog-service/src/controllers/blog.ts:567`) over a list query that selects at most three comments (`:618-635`, `take: 3` at `:633`; the `take: 3` confirmed by me at `f8ce7e0a`). **Class: silent wrong answer.** Harm: every post with more than three comments is labelled "3 comments" on the homepage card and the blog index (`apps/user-ui/src/shared/components/homepage/Blog.tsx:180-185`, `apps/user-ui/src/app/(routes)/blogs/page.tsx:42,146-151`), so a buyer or an admin judging engagement reads a number that is not the count. The UI already prefers `blog._count?.comments` when the server sends it (`blogs/page.tsx:42`); the server never does.
 - the blog-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **376** (108+) [review's 342] - **The public list and detail hand every liker's account id and name to anyone, and deleted accounts are not masked there.** The likes relation is selected in full with `user: { select: { id, name } }` (`blog.ts:607-617` list, `:670-680` detail) and returned unchanged; `formatBlogResponse` masks only `comments` (`:564-570`, via `maskDeletedAuthors`). **Confirmed by me at `f8ce7e0a`:** the list include selects `likes: { select: { id, user: { select: { id, name } } } }`, and the formatter spreads the blog and masks `comments` only. **Class: security.** Harm: an anonymous visitor can enumerate which named accounts liked any post, and a deleted account keeps its name on a public page - the rule `packages/utils/mask-deleted-author.ts:1-4` states and row 13 enforced for reviews and comments.
 - the blog-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **377** (108+) [review's 343] - **The public detail returns every comment, unbounded.** `blogDetailInclude` selects comments with no `take` (`blog.ts:681-700`), unlike the list's three (`:633`), on an unauthenticated route (`routes/blog.routes.ts:88`). **Class: security (availability).** Harm: one popular post's detail response grows with every comment, each carrying an author name and avatar, so the page every visitor loads gets slower and heavier the more successful the post is.
 - the blog-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **378** (108+) [review's 344] - **The admin list and the publish action ignore the author's state, so an admin can publish a post that can never appear.** `getAllBlogsForAdmin` filters only `isDeleted: false` (`blog.ts:231`) and selects the author as id, name, email (`:238-243`; `packages/libs/user-view.ts:190-192`), with no `isDeleted` or `isBlocked` on the author; `publishBlog` accepts Pending or Rejected without looking at the author (`blog.ts:281-284`); both public reads require `author: { isDeleted: false }` (`:587`, `:749`). **Class: silent wrong answer.** Harm: the admin clicks Publish, is told "Blog published successfully" (`:298`), and the post is invisible to everyone; the moderation list gives them nothing that says why.
 - the blog-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **379** (108+) [review's 346] - **The public byline does not use the shared byline view, so the constant and the endpoint can drift.** `packages/libs/user-view.ts:175-188` defines `BLOG_AUTHOR_VIEW`, `blogAuthorSelect` and `pickBlogAuthor`, with the comment that the public blog reads now ask for it from one place. Nothing outside the tests imports them (repo-wide search: only `tests/unit/user-view.spec.ts` and `tests/unit/user-view-surfaces.spec.ts`); the controller inlines the same select at `blog.ts:604-616` and `:655-668` and never narrows the response with `pickBlogAuthor`. **Class: cosmetic.** Harm: the test that pins the byline constant proves nothing about what the endpoint sends, and a column added to that inline select reaches the public API without the constant changing.
 - the blog-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **380** (108+) [review's 347] - **Blog image uploads record no owner, have no delete path, and take the folder from the caller.** `uploadBlogImage` (`blog.ts:1070-1118`) uploads to ImageKit with `folder` from the body (`:1076`, `:1103-1107`), validated only to sit under `/blogs` (`:1088-1092`), and stores no row. **Confirmed by me at `f8ce7e0a`:** `folder` comes from `req.body`, the only check is `/^\/blogs(\/[A-Za-z0-9_-]+)*$/`, and the handler returns `fileId` and `url` with no write; the 5MB cap (`packages/libs/validation/validateImageBase64.ts:15`) and the 240-a-minute limiter (`middleware/rateLimiter.ts:81-86`) are the review's. **Class: money.** Harm: every image a seller uploads is owned by nobody, so none can be cleaned up when the post is deleted or the seller leaves, and the ImageKit bill only grows; at 5MB and 240 a minute one seller can push roughly 1.2GB a minute. This is the class PR 152 fixed for product images and did not touch here.
 - the blog-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **381** (108+) [review's 348] - **A dismissed report can be flipped to reviewed, and that deletes the comment.** `reviewCommentReport` (`blog.ts:1007-1068`) never reads `report.status`: any report id accepts a new `action`, and `deleteComment: true` with `action: "REVIEWED"` soft-deletes the comment (`:1040-1048`); `deleteCommentByAdmin` settles open reports as REVIEWED (`:428-431`), so a later review of the same report succeeds and re-deletes a comment. **Class: silent wrong answer.** Harm: dismissing a report is not final; a second pass over the queue can delete a comment the first pass cleared, and the response says it worked.
 - the blog-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **382** (108+) [review's 349] - **The message-deletion push has no sender registered, so it never leaves the process.** `registerLiveSender` (`apps/chatting-service/src/live-events.ts:9-11`) has no caller in production code, so `pushToParticipants` returns at its `if (!send) return` (`:15-22`) and `deleteMessage`'s push (`controllers/chatting.ts:556-561`) reaches nothing; both clients carry a live branch for the frame and say the opposite in a comment (`apps/user-ui/src/app/(routes)/inbox/page.tsx:238-240` and `:290-300`; `apps/seller-ui/src/app/(routes)/dashboard/inbox/page.tsx:338-340` and `:359`). **Confirmed by me at `f8ce7e0a`:** a repo-wide search for `registerLiveSender` finds the definition, one test that registers its own sender (`tests/unit/chat-message-delete.spec.ts:197`) and one mock - no production caller; `pushToParticipants` no-ops with `send` null. **Class: silent wrong answer.** Harm: a buyer takes a message back, it disappears for them, and the seller keeps it on screen and can reply to something that no longer exists until they reload. Even with a sender registered, `pushToParticipants` writes only to this process's sockets, so with two replicas the other side would still miss it; the bus at `websocket.ts:99` is the path that works and this does not use it.
 - the chatting-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **383** (108+) [review's 350] - **The message unique index is not an idempotency key: it silently merges distinct sends and does not stop a retry.** `@@unique([conversationId, senderId, content, createdAt])` (`prisma/schema.prisma:701`), with `createdAt` taken from the server clock at send time in milliseconds (`websocket.ts:529`); on P2002 the handler reads the existing row back and delivers it as this send (`:537-575`). **Class: silent wrong answer.** Harm, both directions: two identical sends in the same millisecond become one row with both answered as sent, so a bubble disappears on reload; and a client retry after a lost ack has a different `createdAt`, so it is stored twice and the thread shows the message twice. The client already sends `clientMessageId` (`:412-414`), it is echoed back (`:642-643`) and never used to dedupe.
 - the chatting-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **384** (108+) [review's 351] - **A Redis error is published to the receiver as "0 unread", and the badge member is lost for good.** `incrementUnseenCount` swallows its error (`packages/libs/redis/message.redis.ts:33-50`), `getUnseenCount` returns 0 on error (`:52-63`), and the send path publishes whatever that returned (`websocket.ts:596`, `:620-623`). **Confirmed by me at `f8ce7e0a`:** both functions catch, log and continue, and the read returns 0 in the catch. **Class: silent wrong answer.** Harm: during a Redis blip the app actively tells the buyer there is nothing unread, and that message's member is never added, so the count stays wrong until another message arrives in the same conversation; nothing reconciles Redis against the stored rows.
 - the chatting-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **385** (108+) [review's 352] - **The conversation list's last-message preview has no tiebreaker.** `distinct: ["conversationId"]` with `orderBy: { createdAt: "desc" }` and no `id` (`controllers/chatting.ts:165` buyer, `:237` seller). **Class: silent wrong answer.** Harm: two messages written in the same millisecond make the inbox show the older line as the last message, and the two queries can disagree about which one that is. Row 307's root in a different function with a different harm (the inbox preview, not the page boundary) - not a re-find of 307.
 - the chatting-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **386** (108+) [review's 353] - **Clearing the badge is silently dropped over the rate limit, and it spends the send budget.** `MARK_AS_SEEN` returns with no frame and no log once the counter is at the limit (`websocket.ts:426`), and it increments the same counter the send path checks (`:427`, checked at `:489`). **Class: silent wrong answer.** Harm: a buyer scrolling a long thread has badge clears dropped with nothing failing, so the badge stays; and scrolling can exhaust the 30-a-minute budget, after which a real message is refused as "sending too fast". The shared slot is documented (`:423-425`); the silent drop is not.
 - the chatting-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **387** (108+) [review's 354] - **A presence read that fails is shown as offline.** `isIdentityOnline` returns false on any Redis error (`presence-lease.ts:127-136`), and both inbox reads put it straight into the payload (`controllers/chatting.ts:189`, `:197`, `:261`, `:269`). **Class: silent wrong answer.** Harm: during a Redis outage every counterparty reads offline to every buyer and seller; the comment says the value means unknown, not offline, but the payload and the UI have no third state.
 - the chatting-service scope - dispatched, 2026-12-06 17:49, dispatchable.


## Waiting on Zeyad: two questions from the second audit, not rows (2026-12-06 17:48)
- **Q1 (review's 345)** - does a block withdraw a seller's published writing? Both public blog reads filter the author on `isDeleted` only (`blog.ts:587`, `:749` at `d12724aa`), while a blocked seller's products are hidden everywhere (`visibleShopIds` / `liveVerifiedSellerIs`, `packages/libs/mongo/unset.ts:60-71`). Read with row 354, where Zeyad ruled a banned author's articles stay published with a note on the author; that ruling does not answer whether the writing keeps serving. Owner: `Zeyad`. Not a row.
- **Q2 (review's 338)** - is the 2,000-product scoring cap acceptable? `MAX_PRODUCTS_TO_SCORE = 2000` (`controllers/recommendation.ts:9`, `:81-82`); actions on products outside that window score nothing and those products can never be candidates (`services/recommendationService.ts:49-50`, `:60-65`), so past 2,000 items recommendations silently degrade to newest-first. The approach is his call. Owner: `Zeyad`. Not a row.


### Added 2026-12-06 17:49 - tonight's reviews and measurements (the maintainer's; not re-read by me)

- **388** (108+) - **The blog card excerpt runs its blocks together.** From the UI review, rendering the blog grid: every card reads "A glaze that survives the dishwasherWhy the light mattersWinter light is low and..." because `stripHtmlTags` strips the tags without inserting a separator, so each block's last word is joined to the next block's first. **Class: display.** Harm: the visible summary is a run-together sentence on every card in the grid - the most-seen surface in the blog - and it reads as carelessness rather than as a bug. Older than #656.
 - the blog-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **389** (108+) - **The blog detail meta reads "1 comments".** Same render pass as 388. **Class: display, trivial.** Harm: a pluralisation the reader sees on every single-comment post.
 - the blog-service scope - dispatched, 2026-12-06 17:49, dispatchable.

- **390** (108+) - **The order stamp carries two meanings, so clearing it to reopen a row is the wrong lever.** From the lifecycle scope's measurement of the cleared-stamp question, reported in review. The stamp both means "the webhook handled this order" and, through `notAwaitingReconciliation()` on every claim in `apps/order-service/src/jobs/order-lifecycle.job.ts`, "keep this order out of the lifecycle sweeps". A refunded order is reconciled, so clearing the field to reopen a row was always the wrong lever, and the second meaning is invisible at the call site that clears it. **Evidence (the scope's):** clearing the stamp on an abandoned order whose intent succeeded puts it back in the webhook's session read and out of every sweep claim, so after the one-hour grace the sweep claims it as Cancelled with a note saying the webhook never arrived - while the refund is already live. No double refund, but the order exits the queue on a false statement. **Class: money path.**
 - owner: `code` - unassigned in review's call 17:49: a design row, and the paired fix is the repair


### Added 2026-12-06 17:53 - the job-schedules pass, one row now and the rest when the file lands

- **392** (108+) - **DOCUMENTATION AND VISIBILITY, one row: two of the eighteen crons have no last-run an operator can see, and the cron dashboard shows six.** `DEPLOY.md` section 5a says sixteen and lists sixteen while the code has eighteen - `reconciliation_sweep` and `order_card_delivery` are the two nobody documented - and neither has a last-run record anywhere except a `redis-cli` key. The admin cron dashboard hard-codes six jobs, all cart plus product and shop deletion, so the other twelve are invisible there too. A job nobody can see the last run of is a job whose failure is silent. **Fix:** one list of jobs the document and the dashboard both render from (the code's registry, not a hand-kept second list), plus a last-run record per job that survives a restart and is shown where the dashboard shows its six. **Test:** a spec walking the registered crons, asserting both lists cover every one - fails today on two and twelve.
 - owner: `code` - unassigned; the maintainer dispatches
 - provenance: the job-schedules pass, reported in review 17:52; not read by me. The findings file is arriving separately and takes 393 onward.


### Added 2026-12-06 17:55 - the job-schedules pass (the review's, read at `f8ce7e0a`; not re-read by me)

The pass traced eighteen crons, three consumers and five timers. Fourteen findings became thirteen rows, 393-405; the documentation/visibility finding is **392** and is not filed twice; the addendum on the cron lock failing open is **406**. 394, 395 and 396 are the lifecycle scope's three. **393 is a fourth money row in the same file and is not in that group.** 400 is the chatting-service scope's, numbered so the register is complete.

- **393** (108+) - **The abandoned-checkout recovery email retries forever, with no cap, no backoff, and a Stripe call per attempt.** **Where:** `apps/order-service/src/jobs/order-lifecycle.job.ts:543`. The job reads every abandoned order whose `recoveryEmailSentAt` is unset with no `take` and no attempt counter, retrieves its payment intent from Stripe, sends, and stamps only on success; `sendEmail` returns false on an SMTP refusal (`:606-610`), and that order comes back on the next run and the one after, forever. `order-notifications` solves exactly this with `MAX_ATTEMPTS = 5` and a give-up that raises an admin notice (`order-notifications.job.ts:30-34`); this job has neither.
 - owner: `code` - unassigned - a fourth money row in the same file, NOT part of the lifecycle scope's three

- **394** (108+) - **One failed freeze write kills the rest of the case sweep, including the repair phase below it.** **Where:** `apps/order-service/src/jobs/case-sweep.job.ts:112-127`. `decideCase` failures are caught per case (`:97-102`) and the file's own comment says one case that throws must not take the run with it - but that guard covers only the first phase. The two freeze-repair phases call `setFundsFrozen` bare, and that function runs a `$transaction` over two `update`s (`apps/order-service/src/utils/case-decision.ts:139-161`), so a write conflict, a transaction timeout, a dropped connection or a missing row throws out of `runCaseSweep`.
 - owner: `code` - the lifecycle scope (dispatched 17:52)

- **395** (108+) - **The case sweep can only ever look at 25 cases, and a case it can never decide stays in that 25 for good.** **Where:** `apps/order-service/src/jobs/case-sweep.job.ts:36-43` and `:82`. `autoDecideWhere` selects `status: awaiting_seller` with `adminRequestDueAt <= now` and `take: 25`, with no ordering and no attempt stamp. The sweep always asks for `full_refund`, and several refusals are permanent for that ask while the case stays `awaiting_seller`: `order_refund_blocked` when the order's `refundStatus` is `manual`, `pending`, `disputed` or carries an unattributed refund (`utils/case-decision.ts:404-435`, whose own message tells a person to decide it), and `nothing_left` when the order is already refunded in full (`:341-358`). A buyer who cancels while a case is open leaves exactly that: `refundStatus: pending`, case open.
 - owner: `code` - the lifecycle scope (dispatched 17:52)

- **396** (108+) - **The COD receipt job auto-confirms from an unordered page of 100, so an order past its seventh day can be starved.** **Where:** `apps/order-service/src/jobs/order-lifecycle.job.ts:692-712`. The candidate set is every `Cash on Delivery` order delivered and still `Pending`: rows younger than five days, rows reminded between five and seven, and rows past seven that owe the seller a status change. `take: 100` with no `orderBy` and no rotation, so the database picks the page.
 - owner: `code` - the lifecycle scope (dispatched 17:52)

- **397** (108+) - **A rating refresh missed by one hour is lost for good.** **Where:** `apps/order-service/src/jobs/order-lifecycle.job.ts:1335-1345`. The job finds orders whose `updatedAt` falls inside a rolling one-hour window and refreshes their reviews; the window moves with wall-clock time.
 - owner: `code` - unassigned (the maintainer dispatches)

- **398** (108+) - **The cart "follow-up reminder" is not a follow-up, and its cron is not every three days.** **Where:** `apps/product-service/src/jobs/cart-abandonment.job.ts:81`. It calls the same `processAbandonedCarts()` as the daily job, with the same 24-hour dedupe inside (`apps/product-service/src/services/abandoned-cart.service.ts:487-493`) and no use of `emailCount`, so on any day the daily job ran it mails nobody who was already mailed and the follow-up it is named for does not exist: a buyer gets one reminder, then nothing. `0 14 */3 * *` is day-of-month 1, 4, 7... 31, so in a 31-day month it fires on the 31st and again on the 1st. The admin dashboard states "Every 3 days at 2:00 PM UTC" and computes the next run as now + 3 days (`apps/admin-service/src/controllers/cron-jobs.ts:85-92`), which disagrees with the cron it describes at every month boundary.
 - owner: `code` - unassigned (the maintainer dispatches)

- **399** (108+) - **Two locks over one set of carts, and the only thing that stops a double email is a stamp written after the send.** **Where:** `apps/product-service/src/jobs/cart-abandonment.job.ts:45` and `:82`. The daily and the follow-up jobs hold different lock names (`cart-daily-reminder`, `cart-followup-reminder`) over the same rows, so the lock does not stop them overlapping; only the 24-hour dedupe read inside `processAbandonedCarts` does, and that read happens before the send while the stamp happens after it.
 - owner: `code` - unassigned (the maintainer dispatches)

- **400** (108+) - **Chat persistence is switched off by a missing env var, and the process does not exit.** **Where:** `apps/chatting-service/src/main.ts:52-58`, `apps/chatting-service/src/chat-message.consumer.ts:35-38`, `packages/libs/kafka/index.ts:4`. `kafkaEnabled` is false when `KAFKA_API_KEY` is unset or empty, and `startConsumer()` then returns normally after one log line; the comment directly above the call says the service must exit rather than silently drop chats, and `requireEnv` at boot lists only `DATABASE_URL`, `ACCESS_TOKEN_SECRET` and `INTERNAL_SERVICE_TOKEN`.
 - owner: `code` - the chatting-service scope

- **401** (108+) - **The live log consumer gives up permanently after about 26 seconds of Kafka trouble.** **Where:** `apps/logger-service/src/logger-consumer.ts:83-96`. Five attempts with a 2-second delay growing by 1.5x, then it throws, `start()` catches, logs "live logs are off until the service restarts", and returns; nothing retries, the interval is never started, and the process stays up.
 - owner: `code` - unassigned (the maintainer dispatches)

- **402** (108+) - **A failed job record is indistinguishable from a job that never ran, and Redis is the only record.** **Where:** `packages/libs/job-runs/index.ts:20-29`, `DEPLOY.md:368`. `recordJobRun` swallows every error, so with Redis unavailable the dashboard shows "Never" for a job that is running on every replica.
 - owner: `code` - unassigned (the maintainer dispatches)

- **403** (108+) - **The one daily job with a wall-clock hour has no timezone.** **Where:** `apps/order-service/src/jobs/order-lifecycle.job.ts:1323` (`0 3 * * *`). `node-cron` reads the expression in the process timezone, which is the container's, which nothing in the repo pins; the cart jobs pass `{ timezone: "UTC" }` explicitly, and the abandoned-order cleanup and its unresolved-intent digest do not.
 - owner: `code` - unassigned (the maintainer dispatches)

- **404** (108+) - **A single non-JSON line on the logs topic stalls the committed offset.** **Where:** `apps/logger-service/src/logger-consumer.ts:60-75`. `resolveOffset(message.offset)` is called after the parse and the validation, so a message that throws in `JSON.parse` is caught, logged, and its offset is never resolved; with `autoCommit` on, kafkajs commits only up to the last resolved offset.
 - owner: `code` - unassigned (the maintainer dispatches)

- **405** (108+) - **The presence reaper corrects at most 100 lapsed leases a minute.** **Where:** `apps/chatting-service/src/presence-lease.ts:117` (the reaper at `websocket.ts:197`).
 - owner: `code` - unassigned (the maintainer dispatches)

- **406** (108+) - **The cron lock fails open, nothing sets `noOverlap`, and several locks expire before their own tick - so the jobs that read, send and stamp can run twice.** **Where:** `packages/libs/cron-lock.ts:12-24` and `packages/libs/redis/index.ts:8-10` (the client is created with `commandTimeout: 5000`, so a lock command during an outage rejects in five seconds, is caught, and `acquireCronLock` returns true); `packages/libs/lifecycle.ts:51` passes only `timezone` and `name` to `cron.schedule`, and `noOverlap` appears nowhere in the repo; several lock TTLs are shorter than their own tick - `order-recovery-emails` 25 minutes against 30, `order-notifications` 110 s against 120, `order-mark-abandoned` and `order-refresh-ratings` 10 minutes, `case-sweep` 5 minutes against 15. **What decides the damage is whether the job carries its own claim.** Safe because they do: `order-notifications` (the Mongo lease), `order-mark-abandoned` (`abandonOrder`'s status compare-and-set), `order-reconcile-refunds` (the `refundAttempts` claim), the case decisions (the Redis claim, which with Redis down throws so the sweep refuses and fails closed), both freeze repairs, the product purge, shop deletion, the four cart cleanups and the rating refresh. **Not safe:** `cart-daily-reminder` and `cart-followup-reminder` read `emailSentAt`, send and stamp afterwards, and `order-recovery-emails` has the same shape with no cap at all, so two runs both read "never mailed" and both send a real email to a real buyer about the same cart. In between: `order-card-delivery` and the two admin digests dedupe by reading a per-day bucket and then creating, which two concurrent runs both pass, so the seller and the admin can get the same reminder or digest twice.
 - owner: `code` - unassigned (the maintainer dispatches)


### Added 2026-12-06 17:57 - the displayed-numbers pass, seller and admin (the review's, read at `f8ce7e0a`; not re-read by me)

Thirty-one surfaces, 22 rows 407-428 in the row list's order. Its "Active Listings" item is **365**, not a second row. The "correct only by luck" block and the latent list are in the rows file as text, not rows; its eight questions are not in the register, and Q1 (the earnings definition) and Q7 (what "today" means) go in the maintainer's morning report.

- **407** (108+) - **A seller's "Total Revenue" and "Your earnings" include money that was given back.** **Where:** `apps/seller-service/src/controllers/seller-payments.ts:148-181` sums `order.total` over `Paid` with no refund netting, while the seller dashboard's card of the same name is net.
 - CORRECTED at `f8ce7e0a` (17:58): the file is `order-service/src/controllers/order/seller-payments.ts`, filter `status: COLLECTED_STATUS`, no refund netting (`:168-181`). The review's `seller-service` path does not exist.
 - owner: `code` - unassigned (the maintainer dispatches)

- **408** (108+) - **Admin "Seller Earning" and "Admin Fee" are printed for orders that took no money, and for money that went back.** **Where:** `apps/admin-ui/src/app/dashboard/payments/page.tsx:283-292` over `getAdminOrders` (`apps/order-service/src/controllers/order/orders.ts:2853-2920`, no status filter), so it shows 90% of the total for `pending_payment`, `abandoned` and refunded orders.
 - CORRECTED at `f8ce7e0a` (17:58): the fee is `isCash ? 0: platformFee(order.total)` from the shared module, not a bare 90%. What survives is the population - status defaults to `all`, so unpaid and refunded orders print a fee and a seller share, with no refund netting.
 - owner: `code` - unassigned (the maintainer dispatches)

- **409** (108+) - **The seller "Conversion Rate" is clamped at 100 and its denominator is not visitors.** **Where:** `apps/seller-service/src/utils/dashboardData.ts:248-252`, denominator = unique signed-in visitors (`apps/seller-service/src/controllers/analytics.ts:197`): paid orders divided by counted visitors, clamped at 100.
 - owner: `code` - unassigned (the maintainer dispatches)

- **410** (108+) - **"X% of checkouts complete" excludes cash on delivery and every cart still open.** **Where:** `apps/seller-service/src/controllers/analytics.ts:54-61` and `:128-130` (seller), `:150-168` and `:240-249` (admin abandoned carts). Both terms are Paid plus abandoned, so COD `Pending` and open `pending_payment` carts are in neither, and the rate cannot show a drop-off before abandonment.
 - owner: `code` - unassigned (the maintainer dispatches)

- **411** (108+) - **Admin "Active Sellers" is every seller row.** **Where:** `apps/admin-service/src/controllers/dashboardData.ts:171` - `prisma.sellers.count()` with no predicate, labelled "Verified sellers".
 - owner: `code` - unassigned (the maintainer dispatches)

- **412** (108+) - **"Total: N visitors" and the country and device breakdowns count different things.** **Where:** `totalVisitors` is written by `apps/seller-service/src/controllers/analytics.ts:223-263` (unique signed-in visits) while the breakdowns are written by `apps/kafka-service/src/services/analytics.service.ts:213-244` (every geo and device event, anonymous included).
 - owner: `code` - unassigned (the maintainer dispatches)

- **413** (108+) - **"Top Cities and States" attributes every city to one country.** **Where:** `apps/seller-service/src/utils/dashboardData.ts:436-469` - every country carries all cities, `states` is hardcoded to 1, and each city's country is `Object.keys(countryStats)[0]`.
 - owner: `code` - unassigned (the maintainer dispatches)

- **414** (108+) - **Seller "Shop Rating" is a cached average that never notices a refunded order.** **Where:** `apps/seller-service/src/utils/dashboardData.ts:254-257` reads `shops.ratings`, which is recomputed only on a review write, edit, delete or hide (`standing-reviews.ts:118` call sites).
 - owner: `code` - unassigned (the maintainer dispatches)

- **415** (108+) - **Two "Total" revenue figures with different meanings on the seller's own dashboard.** **Where:** `apps/seller-service/src/utils/dashboardData.ts:618-636` - Top Selling Products reports gross line revenue with refunded units included and ranks by gross, while the card above it is net.
 - owner: `code` - unassigned (the maintainer dispatches)

- **416** (108+) - **Seller abandonment "Revenue Earned" is gross of refunds.** **Where:** `apps/seller-service/src/controllers/analytics.ts:55` through `product-line-totals.ts:95-99` - `price × quantity` with no refund netting.
 - owner: `code` - unassigned (the maintainer dispatches)

- **417** (108+) - **Admin "Total Users" counts deleted and blocked accounts.** **Where:** `apps/admin-service/src/controllers/dashboardData.ts:170` - `prisma.users.count()` with no predicate, while the users list hides deleted accounts behind a `showDeleted` toggle (`users.ts:26`).
 - owner: `code` - unassigned (the maintainer dispatches)

- **418** (108+) - **"Paid orders today" is a server-timezone day over placement time.** **Where:** `apps/seller-service/src/utils/dashboardData.ts:216-225` and `apps/admin-service/src/controllers/dashboardData.ts:172-180`.
 - owner: `code` - unassigned (the maintainer dispatches)

- **419** (108+) - **The seller products header counts products the list is not showing.** **Where:** `apps/product-service/src/controllers/products.ts:719-722` - "In Stock: N | Out of Stock: M" over the whole shop, ignoring the filters beside them and ignoring soft deletion, so the two can exceed the "{N} products" printed next to them.
 - owner: `code` - unassigned (the maintainer dispatches)

- **420** (108+) - **Admin funnel "Total Checkouts Started" is paid plus abandoned, and "Recovery Opportunity" is "Revenue Lost" again.** **Where:** `apps/product-service/src/controllers/abandoned-cart.ts` / `analytics.ts:240-262` (the admin abandoned-carts funnel). The first stage cannot show a drop-off before abandonment, and the recovery figure is the same number as revenue lost under a second label.
 - owner: `code` - unassigned (the maintainer dispatches)

- **421** (108+) - **The seller products status filter offers a value the API does not know.** **Where:** `apps/seller-ui/src/app/(routes)/dashboard/all-products/page.tsx:376-384` against `apps/product-service/src/controllers/products.ts:645-656` - `"inactive"` is not in `statusMapping`, so the filter returns the unfiltered list and total, and `Pending` has no option at all.
 - owner: `code` - unassigned (the maintainer dispatches)

- **422** (108+) - **Admin "Unique Buyers" is a count of paid orders.** **Where:** `apps/admin-service/src/controllers/admin/sellers.ts:443-451` - counts paid orders, not distinct buyers.
 - owner: `code` - unassigned (the maintainer dispatches)

- **423** (108+) - **"Total Shop Product Value" adds 0 for every product without a sale price.** **Where:** `apps/admin-service/src/controllers/admin/sellers.ts:455-461` - sums `sale_price || 0`, and `sale_price` is optional, so a shop not running a discount reads 0.
 - owner: `code` - unassigned (the maintainer dispatches)

- **424** (108+) - **"Pending Reviews" counts a state that is not Pending, and sellers who are gone.** **Where:** `apps/admin-service/src/controllers/admin/verifications.ts:29-61` - Pending plus RequiresResubmission, with no `isDeleted` or `isBlocked` filter.
 - owner: `code` - unassigned (the maintainer dispatches)

- **425** (108+) - **Admin products and events totals do not add up to the products that exist.** **Where:** `apps/admin-service/src/controllers/admin/catalog.ts:16-29` and `:86-89` - products require both dates absent, events require `starting_date`, so a product with only an end date is in neither total.
 - owner: `code` - unassigned (the maintainer dispatches)

- **426** (108+) - **Seller discount "active codes" includes expired and exhausted codes.** **Where:** `apps/seller-ui/src/app/(routes)/dashboard/discount-codes/page.tsx:88-166` over `apps/product-service/src/controllers/discounts.ts:79-96` - expired and used-up codes count as active and against the "of 8 maximum".
 - owner: `code` - unassigned (the maintainer dispatches)

- **427** (108+) - **Device percentages are rounded independently.** **Where:** `apps/seller-service/src/utils/dashboardData.ts:534-559` - `Math.round` per bucket.
 - owner: `code` - unassigned (the maintainer dispatches)

- **428** (108+) - **The visitor and device counters lose increments under concurrency.** **Where:** `apps/kafka-service/src/services/analytics.service.ts:214-241` - read-modify-write on a JSON column, so two events arriving together write one over the other.
 - owner: `code` - unassigned (the maintainer dispatches)

**Re-read against master `f8ce7e0a` (2026-12-06 17:59):** all twenty rows 409-428 were read at a ref. **Ten had wrong paths** and are corrected in the rows file (409, 410, 411, 412, 416, 417, 418, 419, 421, 426 - the review cited `controllers/analytics.ts`, `controllers/dashboardData.ts`, `controllers/products.ts` and `controllers/discounts.ts` where the files are `seller/analytics.ts`, `order/analytics.ts`, `utils/dashboardData.ts` and `controllers/product/*`). **One collapsed:** 415's "two totals under the same word" does not hold, because the card is labelled "(before refunds)" and its population filter was fixed by #567 - what survives is that refunded units still rank. **One was narrowed by earlier work:** 422's sale test is the shared predicate now; the buyers half stands. 420's "Recovery Opportunity" half is the review's only. The other eleven hold as written.

**Re-read against master `f8ce7e0a` (2026-12-06 17:59) - the four dispatched money rows:** 393, 394, 395 and 396 all hold as filed, with their cited lines. Two additions the lifecycle scope should have: 393's cart-cooldown branch already stamps without sending, so the guarded half is the double-email path and the unguarded one is the SMTP failure; and `autoDecideWhere` requires `fundsFrozenAt: { not: null }`, so 394's aborted freeze also removes that case from 395's page - the two rows compound. The other ten rows in that batch (397-406) remain the review's evidence only.

**Re-read against master `f8ce7e0a` (2026-12-06 18:00) - rows 397-406:** nine hold exactly as filed (397, 398, 399, 401, 402, 403, 404, 405, 406), each with its cited lines. **400 changed shape:** the `process.exit(1)` guard now exists at `chatting-service/src/main.ts:50-58`, but `startConsumer()` returns rather than rejects when Kafka is disabled, so the guard never fires - the fix is to make the disabled path throw, not to add a guard. That batch is now re-read in full.


## Merge pass at `1922efbb` (2026-12-06 18:00): three commits, three closures

- **323 CLOSED by #635 `4a1cb38d`** - the three interceptors agree: a refusal (400/401) signs out and fails lead plus parked requests as 401; a non-refusal (500, timeout, the CSRF guard's 403) keeps the session and fails with the refresh's own failure. A 403 no longer signs anyone out. Parity spec per app.
- **334 CLOSED by #603 `d12724aa` + `c6485dbf`** - the limiter name is credited (`/(?:Limiter|RateLimiter|RateLimit|rateLimit|expressRateLimit)$/`), the allowlist holds it, the credited mount is the first Express reaches rather than the longest prefix, a limiter in front of another service no longer counts, and an unreadable proxy target fails closed. Fixtures and spec added. Residual: the regex is still case-sensitive.
- **316's transaction half CLOSED by #654 `1922efbb`** - notice and `sellerNotifiedAt` in one transaction, the response carries the stamped row, and the spec can now fail on a split write. The reply half is **358** (Zeyad's), and `sellerFirstReplyAt` still has no writer anywhere.
- **359 is not free to dispatch** - it is **#658**, open at `a84aae9f`, rebuilt onto master after #654, waiting on its checks, and it belongs to the orders scope. **369** is that PR's own follow-up row and stays with the same scope, after it. Neither goes in a queue.
- **358 is a product decision, not a row for a scope.** `sellerFirstReplyAt` has no writer and no seller-service or seller-ui file mentions `help_requests`, so a seller cannot see or answer a help request at all while the buyer's 48-hour window runs against them. Where the seller's answer lands is Zeyad's call. Do not pick it up as a fix.
- **A deliberate behaviour change to know about:** #635 `4a1cb38d` (row 323) means **a 403 no longer signs anyone out, in any of the three apps** - only a refresh answered 400 or 401 ends a session. Recorded in rows 285 and 323 so it is findable.

**Rule added 18:01 after I got 359 wrong:** before calling any row free or dispatchable, check the open PR list as well as master. A row whose fix is already in flight is not free, however green master looks - 359 was #658 at `a84aae9f`, rebuilt onto master and waiting on checks, and I stamped it dispatchable from the code alone.


## New rows 429-432 (2026-12-06 18:05), all four re-read at `8cc3fc0c`

- **429** (recommendation-service scope) - a failed `getUserActivity` returns `[]`, so a swallowed read is served as a plausible empty shelf with `success: true`. Window is a transient second-read failure, not a full outage (the controller's own read 500s first).
- **430** (recommendation-service scope) - the cache branch needs `recommendations.length > 0`, so an empty result is stamped `lastTrained: now` and never cached: the `take: 2000` read plus scoring re-runs on every request. Cost, not correctness.
- **431** (unassigned, coverage) - no spec drives the gateway's `apiLimiter` to a 429, so the `edge-limiter` basis for the routes behind `/seller` (`main.ts:347`) is a mount plus a register entry, not a proof. Pairs with 391.
- **432** (unassigned, two files) - nothing caps abandoned-cart reminders. Two senders share one `abandoned_carts` stamp (`cart-abandonment.job.ts` and `sendRecoveryEmailsJob` in `order-lifecycle.job.ts:543`), and `emailCount` is read only by admin stats. **The maintainer decided the behaviour 18:03: cap at two, the second three days later with its own words, then silence - his call, Zeyad can overrule.**

**PATTERN, named in the rows file's header:** 384, 387 and 429 are the same defect three times in three services - a failure turned into a plausible value. Three in one night is a habit, not an accident.


## Merge pass at `8cc3fc0c` (2026-12-06 18:06): five commits, four closures, one partial moved

- **320 CLOSED by #638** - the dashboard counts `status: "Active"` (`dashboardData.ts:264`) and gained `shopHiddenReasonOf`, so it can say why a shop is not visible. 220-line spec asserts it agrees with the storefront clause on every combination.
- **354 CLOSED by #656** - `SellerStatusNote` on the blog card and detail page, from `isBlocked`. Zeyad's ruling kept: nothing unpublished or deindexed; the card names her, the detail page keeps "This seller".
- **376 CLOSED by #661** - both public reads select `_count: { likes: true }`, the payload carries no liker id or name, and the caller's own like state is its own `{ liked, likesCount }` answer. `blog-like-privacy.spec.ts` covers it.
- **314 CLOSED by #651** - `skipPersonalizationCheck` is gone; `revalidateSessionTotal` throws `PersonalizationRequiredAtConfirmError` and both order-creating callers answer 409. The decision of 17:18 is in the code.
- **299 now 2 of 6** - the seller service's writes carry `sellerCsrf` / `userCsrf` (#655). Three services remain plus the gateway's own writes.
- **431 reconciled** - all 22 edge-limiter entries on `/seller/api` are seller-service routes, added by one commit (#621). Seventeen seller-facing writes, five buyer-facing ones on the same mount. Fourteen matched neither grouping.


## Rows 433-436 (2026-12-06 18:11), all four from the scopes, two of them future breaks

- **433** (chatting-service scope) - a message with no `clientMessageId` is keyed `legacy:<senderId>:<createdAt>`, so two messages from one sender in the same millisecond collapse. **Not on master**: the key arrives with 383's branch, so the row carries a Trigger.
- **434** (unassigned, product-service + user-ui) - the only exit from cart emails is a link that expires (180 days, legacy cut off 2027-01-15) and `PUT /opt-out` exists with no caller in `apps/user-ui`, so there is no account-level screen at all. Cross-referenced from 432.
- **435** (lifecycle scope) - a case the sweep gives up on leaves the queue invisibly. **Not on master**: `sweepGaveUpAt`/`sweepGaveUpReason` do not exist yet; at master the case is retried forever instead. Trigger: the branch that writes them.
- **436** (whoever takes product-service in the CSRF series) - **FUTURE BREAK**: the admin force-trigger posts with a raw `fetch`, no token; it 403s the day product-service gains the wrapper. Trigger named.

**A future break is its own class:** a `Trigger:` line naming the change that makes it real, and no priority of its own.

## Closures found while vetting the seller-ui block (2026-12-06 18:10)

- **157** - `track-visitor` now needs `hasUserAccount`; the body-`shopId` half was decided, and the file says why.
- **204** - the seller inbox reads `wsReady` (16 occurrences); the reconnect edge exists.
- **232** - the seller order page shows the server's refusal through `updateStatusMessage(err)`.
- **261 and 262** - #575 `3be2bf1c` dropped the literal trend percentages from both dashboards.
- **336** - the `{ not: true }` comment now states the right thing and why.
- **365** - #638 closed it with 320: `activeListings` is zero for a shop the storefront hides.


## Two corrections and a rule (2026-12-06 18:11)

- **435's fix is now the review's wording**, after the lifecycle scope pushed back: a queue of given-up cases - reason, age since the give-up, money on the order - and a filter on the admin case list is the cheap version that is not enough, because a filter is a setting someone has to remember. If the filter ships first, the queue is still owed.
- **293 belongs to the displayed-numbers scope**, not the seller-ui scope: 407 already established `netRevenueOf` and the "after refunds" label, and one owner for the money definition beats a clean block boundary. The seller-ui scope stays at four rows.
- **Closed with evidence is the default exit for a row.** A row found already fixed is a success, recorded with its path and sha - not a miss, and never quietly deleted.


## Class-level rows (2026-12-06 18:12)

The rows file now has a section at the top for the three class-level rows - the ones that stop a fourth and fifth instance being filed rather than fixing one site:

- the **failure published as a plausible value** (384, 387, 429);
- **shape tested, wiring not** (391, 431);
- **437** - a required Boolean added to a collection that already had rows is invisible to every filter that treats false as the default. `prisma/schema.prisma` has 16 required Booleans with defaults and 6 optional, and nothing records which arrived after rows existed. Known instance: `emailOptOut: false` in the cart sweep (`cart-abandonment.job.ts:135`, `:146`, `:233`, `:254`), and `scripts/backfill-legacy-defaults.mjs` does not include that field. **First step is a scan, not a fix.** Owner: the hygiene scope, after 401-405 - named so nobody else picks it up.


## Rows 438-441 (2026-12-06 18:18)

- **438** (blog-service scope) - a claimed report whose comment delete fails can never be finished; the retry is answered "already reviewed". **Not on master**: at master the update is unconditional and the claim + 409 arrive with #672, so the row carries a Trigger.
- **439** (blog-service scope) - the public blog payload still returns `comments[].user.id`, a stable id beside a public name, so a commenter can be tied across posts. Same family as 376, which fixed it for likers next door.
- **440** - **does not reproduce.** The `every` guard is at `product/images.ts:92` and a two-row fixture (`product-image-ownership.spec.ts:95-108`) already fails if it becomes `some`. Filed as a correction so it is not re-filed; the review should be asked which file they were looking at.
- **441** (seller-ui scope) - a delete failure in the seller inbox reports through `window.alert` on a page that has a toast provider. Small enough to ride with 341 or 308.

**Class section updated:** "a guard that would pass with its own guarantee removed" now names 391 and 431, and says plainly that the `every`/`some` candidate did not hold - the fixture that would catch it already exists, which is the standard the class asks for.


## Merge pass at `6d2bea1a` (2026-12-06 18:19): six commits, six closures

- **372 CLOSED by #659** - `visibleShopIds` now filters the recommendation reads (`recommendation.ts:6`, `:37`), so a blocked or unverified seller's products are off the buyer's homepage.
- **380 CLOSED by #666** - blog images are recorded against the shop, placed in `/blogs/<shopId>`, and removable through a real delete path (404 / 403 / 409 live product / 409 live cover, then CDN delete and a shop-scoped deleteMany).
- **381 CLOSED by #672** - the report claim is the update itself; a settled report is answered 409 rather than re-decided.
- **382 CLOSED by #662** - `pushToParticipants` is a real sender on the live bus; the spec asserts a `MESSAGE_DELETED` frame reaches buyer and seller.
- **392 CLOSED by #663** - `DEPLOY.md` says eighteen and names the two missing; the dashboard builds from `cron:registry`, so registered jobs appear and unregistered ones stay visible as not registered.
- **399 CLOSED by #664** - the sweep claims each cart before sending (`emailLeaseUntil`), releases on a failed send, and the stamp clears it. `cart-reminder-claim.spec.ts` covers it.
- **406 stays open** - the lock still fails open and `noOverlap` is still nowhere in production code. #664 fixed the carts, not the lock.

## Corrections and one new row (2026-12-06 18:19)

- **440 stands, and my correction was wrong.** I read `8cc3fc0c`, which predates #666; the blog delete path (`blog.ts:1263`, `images.every`) did not exist there. At `6d2bea1a` the guard is real and no delete fixture mocks two rows for one `file_id`, so `every` -> `some` would be green. Copy the two-row fixture from `product-image-ownership.spec.ts:95-108`.
- **Rule added to the header:** a row names the sha it was read at, and a DOES NOT REPRODUCE row says which sha it was checked against and whether the code may be newer.
- **438 is live** - #672 put the claim on master, so the 409 dead end reproduces now.
- **442** (blog-service scope) - the admin blog queue shows no badge for a deleted author, so a refused publish has no visible reason. Blocked on widening the admin-ui author type (`useBlogs.ts:17-19`). Trigger: #685.


## Rows 443-445 and 299 at 3 of 6 (2026-12-06 18:22), read at `0bf01712`

- **443** (class row, owner `code`) - the discount-code liveness rule is written twice: `isDiscountCodeActive` on the seller's page and the inline rule in `resolve-coupon.ts:48-56`. They agree today and nothing compares them. The page's copy is #688's and is not on master yet, so the row says which side is pending. Not urgent; the transaction boundary is what makes it bigger than it reads.
- **444** (owner `code`, going to the chatting-service scope) - `deleteMessage` authorises on `actorIds.includes(message.senderId)` (`controllers/chatting.ts:504`, check at `:517`), so a browser holding both cookies deletes with the wrong identity. Measured by the review: two identities on a buyer's message returns 200; without the buyer identity it is refused. Low - it is a hide, audited, and admin reads still see the row.
- **445** (owner `code`, low) - limiter keys fall back between identities (`accountWriteLimiter.ts:22-23`, `loginRateLimiter.ts:184`), so one account's writes spend another's budget. The address fallback is deliberate and correct; the identity fallback is not.
- **299 is now 3 of 6** - #674 gives the admin service the token, the secret at boot and the CORS header, with a spec for all three. Remaining: order-service, product-service, and the gateway's own writes.

**Two notes in the header:** the actor-set shape is one site, not a family (444, and no scan to run), and `isAuthenticatedFresh` checking every loaded identity's token version is the safe direction and is not to be "fixed" into a single-identity check.


## Row 446 (2026-12-06 18:23)

- **446** - FUTURE BREAK, the other half of #687. A job run whose Redis write fails is written to `audit_logs` as `job.run_record_failed` with `actorType: system`, and nothing reads those rows back: the admin read was reverted because a module-level prisma import constructs a client and breaks `tests/unit/read-route-limits.spec.ts`, and a lazy `await import()` slips past the PR's own module mock. Trigger: #687 merging. The fix is the lazy import plus two tests, one of them proving no client is constructed at module load.


## Rows 447-449 and 443's held-claim arm (2026-12-06 18:25), read at `52357253`

- **448 - HIGH ON DISPLAY, read this one first.** A shop's conversion rate divides paid orders by a visitor count that only includes signed-in visitors (`analytics.ts:203-217`, increment at `:255-258`), so it overstates itself on any shop with anonymous traffic - which is most of them. A seller decides on that number. Either count anonymous visitors or say on the card that only signed-in ones count.
- **449** - no session counter exists, so "orders per session" has no denominator. Inventing one in a hurry is how the neighbouring denominators went wrong.
- **447** - the eight-active-code cap lives only in the seller page: `createDiscountCodes` checks uniqueness and never counts the seller's existing codes, so the API allows twenty while the page says "8 of 8 maximum".
- **443** gained the held-claim arm: `coupon-claim.ts:260-269` refuses at `usedCount + held >= maxUses` counting live unexpired claims, so a code with 2 of 3 used and one checkout in flight is refused at the door while the page counts it active. The page's honest label is "codes a buyer can start a checkout with".


## 341 closed (2026-12-06 18:25)

- **341 CLOSED by #660 `52357253`** - the seller inbox scroll effect runs on the thread instead of the draft, and only scrolls when the reader is already at the bottom (`atBottomRef`), so an arrival no longer yanks a seller reading history. `inbox-parity.spec.tsx` grew with it. The seller-ui block is now 421, 426, 308 (seller half), 441.


## Row 450, 308 partial, and two notes (2026-12-06 18:27)

- **450** (`code`) - admin-ui still carries the session-recovery sentence as a four-second toast (`ToastProvider.tsx:47`) while seller-ui is moving it to a persistent banner (#692). The sentence describes a condition that lasts until the document reloads, so a toast cannot carry it. Fix: move `apps/seller-ui/src/utils/session-recovery.ts` to `packages/utils` and have both consoles subscribe, rather than two copies of a persistent-notice rule.
- **308 is now partial** - the seller half is #692 (in flight), the admin half is 450.
- **A merge with no analysis is not a clean merge:** both CodeQL jobs on #672 `95037b30` finished `cancelled`, so that merge has no analysis at all. Not to be read as clean; no action available because the token cannot re-run a workflow.
- **New section, "Checks that cannot currently tell the truth":** `tsc` hidden inside the main job, fifteen suites failing to import under Node 22, and `chat-bus-presence` needing a real `redis-server` binary (8 cases red on clean master, `tests/unit/chat-bus-presence.spec.ts:119-138`).

## Rows 451-464 (2026-12-06 18:50, read at `0851c076` unless a row names its head)

- **451** (`code`, product decision on the definition) - the admin funnel's three abandoned reads carry `isDeleted: false` (`analytics.ts:160, 166, 179`); inert today because the 30-day window and the 30-day cleanup are disjoint, with nothing tying the two constants. The review's "drifts as the sweep runs" does not reproduce as stated; the seller handler already documents the same decay and fixed it.
- **452** (product decision, then `code`) - the seller conversion rate counts refunded orders as paid (`saleOrderWhere`, `order-status.ts:38-43`, `dashboardData.ts:241-251`). Lands after #696.
- **453** (`code`, PENDING ON #690) - timezone guard: constant cron skipped, zone name unvalidated, scan limited to `src/jobs`.
- **454, 455** (`code`, PENDING ON #665; 454 rides with #632) - the give-up fields are rendered nowhere; `manual` and `pending` refusals are moments written as permanent give-ups. 454 also carries the `sweepAttempts: 0` sentence.
- **456-459** (`code`; payment scope) - 456 partially reproduces (only `refundAlreadyIssued` conflates; neither caller issues money on it); 457 duck-typed Stripe errors, four sites; 458 webhook 400 on every `constructEvent` failure; 459 `tokenVersion` read-then-write, four sites, and a stale write can lower the version.
- **460** (`code`, trivial) - `@prisma/client` ^6.13.0 against `prisma` ^6.10.1, lockfile installs 6.13.0 and 6.10.1.
- **461** (`code`, PENDING ON #632, needs the Paymob API) - a Paymob hand refund still lets the clear complete the order. **462** (product decision) - a provider-only refund lives in prose, not `refundedMinor`.
- **463** (`code`, PENDING ON #704; hygiene scope first refusal) - render `recordFailures` on the admin cron-jobs page. **464** (fixed in #705, PENDING its merge) - the chat shutdown drain closed nothing.
- **Open item, not a row:** the identity in master history and the Contributors list, awaiting Zeyad on a history rewrite. **Branch convention:** `agents/row-<n>-...`.
- **Section corrected:** "Checks that cannot currently tell the truth" is one entry now - `tsc` hidden in `main`, twelve errors across blog, chatting and logger services. The Node 22 and redis items were developer-machine harness notes, not repo defects.

## Merge pass at `72e8542d` (#665) and row 465 (2026-12-06 18:54)

- **Master moved to `72e8542d`** - #665 "case-sweep: one failed freeze no longer aborts the repair, and the decision page cannot starve (rows 394, 395)". Ancestry checked with `git merge-base --is-ancestor`, not taken from the commit message.
- **394 CLOSED** - each freeze repair is per-order try/catch pushing to a new `result.failed` (`case-sweep.job.ts:241-262`, `:270-289`), and the claim write is guarded the same way (`:169-176`).
- **395 CLOSED** - the page is ordered (`autoDecideOrder()`, `:57-60`), backs off per case (`:157-163`), claims the attempt before deciding (`:166-176`), and excludes a given-up case (`:103`).
- **454 and 455 are no longer pending: they reproduce at master.** Nothing under `apps/admin-ui` or `apps/admin-service` reads `order_cases` at all, so the give-up fields still have no surface. The `sweepAttempts: 0` arm is now pinned by `optional-column-filters.spec.ts:236-247`.
- **465 added** (`code`, not urgent, do not let it jump a defect) - `tests/unit/optional-column-filters.spec.ts` is a shared append target, so each merge re-conflicts the next PR in it; #665 conflicted #632, #667 and #669 at once.
- **No ninth row for the cleanup-callers spec.** That instance is already row 337's occurrence (2), with the full list of seven tree-walking specs and the shared-walker fix. 337 now also records the verification pass's clean-tree confirmation at `52357253` and that none of the seven walkers had gained a skip list at `72e8542d`. A new class bullet points at 337 as the list.
- **Reading a CodeQL annotation (2026-12-06 19:09, the review's ruling on #632):** the register now carries "The four CodeQL annotation shapes" at the top of the rows file. The short version: a missing-rate-limiting flag on the auth-guard line of a route whose limiter follows it and is keyed on the authenticated principal is a **false positive with a reason** (#632's `/admin-reconciliation-queue`, `order.routes.ts:369-375`, key at `middleware/rateLimiter.ts:22-27`) - no row, no change. A limiter with nothing driving it to a 429 is real (431, 328). A pre-existing annotation on lines a diff touched is 332's. A missing-CSRF flag on an app-level `cookieParser` line is 329. **An annotation is cleared by reading the code, never by counting annotations.**

## Merge pass at `2b52039e`, rows 466-467 (2026-12-06 20:58)

- **Closed, ancestry checked:** 383 (#675 `34d96181`), 385 (#697 `17509eaf`), 444 (#695 `77e51a22`), 375 (#668 `2b52039e`).
- **466** (`code`, chatting-service scope; 383's residual) - the seller inbox sends no `clientMessageId` and clears every optimistic bubble on its own echo (`seller-ui.../inbox/page.tsx:484-491`; payloads `:586-592`, `:661-667`). Two notes ride with it: no timeout/resend/pending styling for an unsettled bubble on either client, and Delete on an unsettled bubble is a 400 (`chatting.ts:511`).
- **467** (`code`, PENDING ON #703) - `belowPinnedMinor` never exercised by the spec; add required `{24,12}` against `24.10.0`.
- **468** (`code`, PENDING ON #703, same change as 467) - the wording case negates "will fail"; the positive `weaker evidence` assertion exists but only for the wrong-major input. Assert it for all three messages.
- **469** (`code`, order-service) - `case-decision.ts:676` writes the decided marker unconditionally; compare-and-set on the claim token. Defence-in-depth, refund key is the guard.
- **470** (`code`, low, with #679) - comment `abandoned-cart.service.ts:476` goes false when #679 lands.
- **426 addendum** - `page.tsx:76` still `>= 8` after #688; use `canCreateDiscountCode`. The server has no cap (question for the maintainer).

## Merge pass at `dd8e1fa2` (#632), 21:17

- **279 CLOSED** (queue exists). **461 and 462 are now OPEN AT MASTER**, both reproduce unchanged in the merged code; dispatch against master, not the PR. #632 was a squash, so ancestry of the PR head cannot be used; the code at `dd8e1fa2` is the check.
- **471** (`code`, PENDING ON #693) - `abandonmentRate` unpinned (add 10 started / 4 abandoned = 40); seller and admin count abandoned over different populations. Re-read 451 against it.
- **472** (`code`, low, PENDING ON #701) - "Paid today" filters `createdAt`; paid timestamp or say "placed today". DST-start day measured fine.

## Merge pass at `04c601ba`, 21:31 (four squash merges: #667, #705, #693, #679; checked by code, ancestry of PR heads cannot be used)

- **CLOSED:** 396, 410, 464. 396 survives small (no id tiebreak; wiring spec reads source text).
- **PARTLY FIXED, still open:** 406 (release-if-ours and default noOverlap landed; cron fail-open by design, TTL-vs-tick and per-row claims unverified), 469 (release fixed, marker write at `case-decision.ts:678` still unconditional).
- **OPEN AT MASTER:** 470 (comment now false), 471 (unchanged after #693).

## Pass at `dbc4f84f`, rows 473-477, shape 5 (21:41)

- **473** (`code`, small, dispatchable) - `cleanup-abandoned-callers.spec.ts:28-32` walks into `dist/`; skip build output. Face of 337.
- **474** (`code`/CI) - `nx.json` `test` dependsOn `^build`; auth-service already has a test target with `passWithNoTests` and no specs, so "no project defines one" does not hold; which projects the plugin infers is unverified.
- **475, 476, 477** (`code`, order-service, **NOT for dispatch: the money review is ruling first**) - webhook discards completeOrders' result; commitReservation ignores row quantity (COD has no held-units split); reservedStock fallback can spend another buyer's hold.
- **Shape 5** recorded in the register (missing-CSRF, route-level cookieParser, first instance #684, merged `dbc4f84f`). Row 357 unchanged: still unenforced at completion.
- **Ruling 21:41:** **475** real defect, narrow (diff the return of `completeOrders` against `completableOrders` and flag the difference before deleting keys), dispatched in review. **476** guard rail, not dispatchable. **477** as designed, not a defect.

## Merge pass at `2cc5fe52` (#701, squash)

- **418** clock fixed (Cairo day), label still says "Paid" over `createdAt` - that is **472**, open at master. Not closed.
- **478** (`code`, low) - the clear refuses `refunded` with no `refundedMinor` as "in the refund path"; the row stays in the queue. Settle from the provider or give it its own message.

## Pass at `490c8292`, rows 479-483 (00:25)

- **475 CLOSED** at `82505e8e` (#706): lost claims are diffed, state-checked and flagged before the keys are deleted.
- **479** (`code`, money, high) - an order Cancelled before the session read, null intent and no `refundStatus`, is acknowledged as a duplicate and the event marked processed.
- **480** (`code`, money, high; patch reported in progress, not landed) - the cancelled-while-paying branch has no `recordReconciliation`.
- **481** (`code`, low; patch ordered) - duplicate delivery re-stamps and re-notifies a stamped order.
- **482, 483** (`code`, low, wording) - the unclaimed branch says "stock released / refund or re-source"; a missing row says "cancelled".

## Merge pass at `490c8292`, second part (00:30)

- **CLOSED:** 473 (#707 `dd1c187a`), 409 (#696 `f75bd157`), 370, 371, 373, 374 (#677 `bf4111fb`). **452 open at master** (refunded counted as paid; #696 made it visible). #708 added `docs/WORKFLOW.md`; its branch-name rule conflicts with the `agents/row-<n>` convention (decision for the maintainer).
- **452 dispatchable** (seller-service `dashboardData.ts`): derive the conversion numerator from `revenueRows` with `netRevenueOf(order) > 0`, drop the `totalOrders` count; update `conversion-rate-unclamped.spec.ts` (it mocks `orders.count` twice) and add a refunded-row case expecting 100 not 150. Behind 479 and 480.
- **Branch names** from now: `row-<n>-<slug>`, no `agents/` prefix (00:15).
- **356 DECIDED** (Zeyad, 00:15): seller sets estimated delivery at shipment, default shipment + 7 days, buyer sees it, not-received window runs from it. Read sites at master `490c8292` are more than five (case-rules 72/116/122, cases.ts 86/220, order-notifications job 119/158, mail template). With the infra scope.

## Merge pass at `9870de7c` (00:31)

- **CLOSED:** 359 (#658, `076ab513`), 407 (#676, `9870de7c`). 408 (#678) still open, stacked on 407.



- **484** (`code`, a scope; **work row from decided 358**) - the seller sees open help requests addressed to them and answers from there; the answer writes a system message into the existing conversation, with a deep link. No new thread type. The `message` model has no kind field today; the scope raises the open design points named in the row.

## Merge pass at `a1f6ad64` (00:40)

- **CLOSED:** 408 (admin payments money, `a1f6ad64`), 377 (comments paged, `1dca8217`).
- **484 decided points (00:38):** line visible to both sides; seller can decline (its own line); answering stamps `sellerFirstReplyAt`; no new thread type. Open: mapping with several orders, `senderType`/`senderId` on a server-written line.
- **485** (`code`, infra scope, **CSRF remediation, three services**) - chatting-service (`POST /create-user-conversationGroup`, `DELETE /message/:messageId`, `chat.routes.ts:14,:19`), order-service and product-service state-changing routes have no route-level CSRF/origin check; the gateway `originBackstop` passes a no-Origin request and all GETs. Four other services have route-level CSRF. The scope enumerates the routes.


## Merge pass at `80c01e80` (2026-12-07 00:44) - five commits, read at master, PR heads not ancestors

Read at master `80c01e80`. The five commits between `a1f6ad64` and it are #702 `4fecbe77`, #703 `e4c799d1`, #688 `b4721dd1`, #680 `5af1de25`, #694 `80c01e80`. Each is a squash, so ancestry proves nothing; every verdict below is on the code at `80c01e80`.

- **386 CLOSED (#702).** A badge clear has its own counter and ceiling, `seenCount` / `SEEN_RATE_LIMIT = 120`, beside the send's `messageCount` / `RATE_LIMIT = 30`, reset by the same interval (`apps/chatting-service/src/websocket.ts:311-325`). The clear checks and increments only its own counter (`:443`, `:470`); the send path is untouched (`:532`). A refusal is now answered with a `SEEN_NOT_CLEARED` frame, `code: "rate_limited"`, and logged once through `reportOnce` (`:444-464`). Tests: `tests/unit/unseen-badge-socket.spec.ts:203-233` (40 clears then a message: no rate-limit error, one `NEW_MESSAGE`), `:251`, `:293` (the refusal frame).
- **388 CLOSED (#694).** Block tags become a space before the rest are stripped, then whitespace is folded and trimmed (`packages/utils/html/strip-html-tags.ts:37-42`, `:48-51`); inline tags stay glued on purpose (`:24-25`). Tests: `tests/unit/strip-html-tags.spec.ts:36-38`, `:41-47`, `:50-55`, `:58-60`. Both excerpt sites call the helper (`apps/user-ui/.../blogs/page.tsx:29`, `.../homepage/Blog.tsx:48`).
- **401 CLOSED (#680).** `connectUntilConnected` retries for the life of the process, 2 s growing 1.5x to a 60 s cap, no attempt ceiling (`apps/logger-service/src/logger-consumer.ts:97-117`), and `getStatus()` exposes `connected`, `batchLoopRunning`, `connectAttempts`, `lastConnectError` (`:283-292`). Tests: `tests/unit/logger-consumer-retry-offset.spec.ts:86-101`, `:104-119`.
- **404 CLOSED (#680).** `resolveOffset` is in the `finally` (`logger-consumer.ts:141-150`), so an unparseable line, a non-log line and a tombstone all move the committed position. Test: `logger-consumer-retry-offset.spec.ts:134-156` (offsets `5,6,7` resolved, the good one queued).
- **426 CLOSED for the count, with one follow-up left in the row (#688).** `packages/utils/discount-code.ts` adds `isDiscountCodeActive` (`:43-52`), `summarizeDiscountCodes` (`:66-74`) and `canCreateDiscountCode` (`:77-80`); the page uses them and disables Create on the live count (`apps/seller-ui/src/app/(routes)/dashboard/discount-codes/page.tsx:96-97`, `:115`, `:131-135`). Tests: `tests/unit/discount-code-active-count.spec.ts:32-92` and a source-text guard at `:97-122`. **Not closed:** the server still enforces no cap (`apps/product-service/src/controllers/product/discounts.ts:9-40` checks uniqueness only), so the eight-code ceiling is client-side.
- **443 still open, half landed (#688).** The page's rule is now a named predicate, but `apps/order-service/src/utils/resolve-coupon.ts:48-55` still carries the inline copy and nothing in order-service imports the shared one; the spec pins the page's predicate and never executes the checkout's, so the two can drift again silently. Fix unchanged: put `resolve-coupon` on `isDiscountCodeActive`, or write the spec that drives both.
- **467 and 468 still open at master (#703 merged unchanged).** `scripts/check-node-version.js:48-49` is still only exercised by a case whose expected message arrives through the ESM-floor branch (`tests/unit/node-version-guard.spec.ts:31-35`), and `:44-48` still carries the negative `not.toMatch(/will fail/i)` with `toContain("weaker evidence")` on the wrong-major input alone. Both fixes stand as written in the register.
- **Rows: no new rows this pass.** Row numbers still run to 485, next free 486.

## Row 486, filed 00:45 on the instruction (the server does not enforce the discount-code cap)

Read at master `80c01e80`, in code.

- **486 - the eight-code ceiling lives only in the seller's page; the API creates unlimited codes.** `createDiscountCodes` (`apps/product-service/src/controllers/product/discounts.ts:9-76`) checks uniqueness (`:29-40`, plus the `P2002` catch at `:57-68`) and creates (`:44-56`); it never counts. The route is `POST /create-discount-code` behind `isAuthenticated` and `isVerifiedSeller` (`apps/product-service/src/routes/product.routes.ts:68-74`) and the schema validates fields only (`apps/product-service/src/schemas/product.schemas.ts:39`). The cap exists once, in the client: `MAX_ACTIVE_DISCOUNT_CODES = 8` (`packages/utils/discount-code.ts:27`), read by the page through `canCreateDiscountCode` into `disabled={!canCreate}` (`apps/seller-ui/src/app/(routes)/dashboard/discount-codes/page.tsx:97`, `:115`). A seller with eight live codes can POST a ninth and get 201; the page then shows "N active codes of 8 maximum" with Create disabled. **Fix:** count the seller's codes in the handler and refuse at the cap, using `summarizeDiscountCodes` and `MAX_ACTIVE_DISCOUNT_CODES` from `@packages/utils/discount-code` - the same predicate the page shows, which is also 443's remaining half. The count is not transactional (two parallel creates can both pass), and that race already exists in the page. **Test:** eight live codes then a create asserts a 4xx and no row; eight codes with some expired or spent asserts the create is allowed. **Severity:** low, rule-in-client. **Owner:** unassigned, the maintainer dispatches.
- **443 stays open as an in-flight item.** Its remainder (put `resolve-coupon` on the shared predicate, or write the spec that drives both) has been handed to the scope rather than waiting in the queue (00:44).

## Merge pass at `bbffca6c` (#704, row 402's read half), 2026-12-07 00:46

One commit, `bbffca6c`, read at master; squash, so the PR head proves nothing.

- **402 PARTLY FIXED.** The swallow is gone. `recordJobRun` still never throws, but a Redis failure increments a process-local counter, remembers the last failure, logs it, and writes an audit row `job.run_record_failed` to Mongo through the shared sanitiser (`packages/libs/job-runs/index.ts:24-44`, `:70-110`); `status` and `durationMs` survive, `redisError` and `startedAt` are dropped and named in `droppedKeys`. `getJobRecordFailures()` (`:136-183`) reads them back with a `readError` that separates a broken query from no failures, and the admin job list returns it as `recordFailures` beside `stats` (`apps/admin-service/src/controllers/cron-jobs.ts:305`). `audit_logs.actorType` gained `"system"` (`packages/libs/audit/audit-log.ts:4-7`, `prisma/schema.prisma:890`). Tests: `tests/unit/job-run-record-health.spec.ts:75-158`, `tests/unit/cron-jobs-record-failures.spec.ts:34-63`. **Open half:** the counter has no reader outside its spec (`git grep jobRunRecordHealth` at `bbffca6c`: definition and test only), so no health endpoint exposes it - the row's own test asked for exactly that. The Mongo row is readable at the API, so the record is no longer indistinguishable from absence; the operator's screen is 463.
- **463 still open, re-read at master.** `recordFailures` is on the API and no admin-ui file reads it (`git grep` at `bbffca6c`: controller and specs only). Fix unchanged: render it on `apps/admin-ui/src/app/dashboard/cron-jobs/page.tsx` with `droppedKeys` per row and an error state for a failed read; the API now supplies `readError`.
- Rows unchanged in number: 486 is the highest, next free 487.

- **Ruling at 00:47 (the maintainer's): 402 is CLOSED, and its visibility half moves into 463.** The record is no longer swallowed, it is durable in Mongo through the shared sanitiser, and it is readable at the API as `recordFailures` with a `readError` - that is the failure being visible to a reader. The screen that would show it belongs to 463, so 402 is not left half-open.
- **463 now carries both halves of that page.** It must render `recordFailures`, show `readError` as a failed read rather than an empty table, and name `droppedKeys` per row. It must also either display the process-local counter `jobRunRecordHealth()` (`packages/libs/job-runs/index.ts:38-42`, no reader outside `tests/unit/job-run-record-health.spec.ts`) or that counter comes out - a counter nobody can read looks like observability and is worse than none. The API half is already on master (`:136`, `apps/admin-service/src/controllers/cron-jobs.ts:305`), so 463 is now a UI row.

## Merge pass at `c2303d68` (rows 479, 480), 2026-12-07 00:59

One commit, read at master; squash, so the PR head proves nothing. "A paid webhook that finds a cancelled order records the debt instead of a duplicate".

- **479 CLOSED.** The `anyOrder` branch now catches the case it fell past: a `Cancelled` order with no `refundStatus`, no matching intent and a charge that took money is logged, sent to the admin notice, written into the reconciliation queue with the event, the intent, the amount and the order ids, and its event key set to `needs-reconciliation` instead of `processed` (`apps/order-service/src/controllers/order/orders.ts:574-625`). The queue write has its own try/catch, so a queue failure still leaves the notice and the log. Tests: `tests/unit/stripe-webhook-lost-claim.spec.ts:111-144` (200, key `needs-reconciliation`, not `processed`, notice names the order, `recordReconciliation` called with the four fields) and `:146-161` (an ordinary duplicate is still `processed` and never queued).
- **480 CLOSED.** The cancelled-while-paying branch now writes the debt into the reconciliation queue as well as the notice (`orders.ts:198-213`, call site `:1072-1078`), so a notice that scrolls away is no longer the only record. Its stated test - a rejecting notification write must not lose the money - holds by construction: the notice is written inside a function whose whole body catches and logs (`:143-161`), so a failed notice cannot skip the queue write. What is missing is an assertion for that case; the tests assert the call and its fields (`stripe-webhook-lost-claim.spec.ts:199-217`).
- One comment nit recorded, not a defect: the queue's catch says "The notice is already written", which is only true when the notice succeeded.
- Rows unchanged in number: 486 is the highest, next free 487.

## Rows 487-491, filed on the limiter register cut (the counter sees requests, the effect leaves the system)

Five entries in `LIMITER_BASELINE` are exempt because their route carries no limiter of its own, and every one of them is credited to the same pair: the `api-product` mount's 200 a minute per address, under the api group's 600 a minute backstop (`apps/api-gateway/src/rate-limiters.ts:72-93`). For these five that is not a bound on what they do. The bucket counts requests; three of them mail one buyer (#2, #7, #10) and two run the whole reminder batch (#5, #8), so neither the number of emails nor the number of runs is what the bucket measures, and a route that leaves the system cannot be bounded by a counter on requests. The register now says that in each reason - the rule requiring a reason to name a rate is in the cut that files these rows - and the rows are the fix. None of them is in that cut.

- **487** (`code`, security) - **`POST /product/api/abandoned-cart/admin/force-trigger/:userId` mails one buyer a real reminder, and the edge bucket does not count the emails.** Route at `apps/product-service/src/routes/abandoned-cart.routes.ts:45` (`isAuthenticatedFresh`, `isAdmin`, `adminCsrf`); handler `adminForceAbandonedCartEmail` at `apps/product-service/src/controllers/abandoned-cart.ts:423`. The `userId` comes from the path, the handler reads every abandoned cart with `getAbandonedCarts(0)` to find that one, then sends through `sendAbandonedCartEmail`. **The defect:** 200 a minute per address is 200 emails a minute to buyers the operator names, and nothing caps how often one buyer is written to. **Fix:** a per-buyer cap (one reminder per buyer per window) and a per-operator cap, both checked in the handler; the whole-table read per call goes with them. **Test:** two calls for the same buyer inside the window - the second refuses and no second email is attempted; a call for a different buyer still passes. **Owner:** unassigned, the maintainer dispatches.
- **488** (`code`, security) - **`POST /product/api/abandoned-cart/process` runs the entire reminder batch, and the edge bucket counts requests, not runs.** Route at `abandoned-cart.routes.ts:38`; handler `processAbandonedCartsController` at `abandoned-cart.ts:177`, which calls `processAbandonedCarts()` and reports `sent`/`errors`. **The defect:** 200 a minute is 200 full batch runs a minute, each mailing every abandoned cart the query returns. **Fix:** one run per window, which the scheduler already implies - the route refuses a second run inside the window and says when the next is allowed. **Test:** a run, then a second immediately - the second refuses with the window; after the window it passes. **Owner:** unassigned, the maintainer dispatches.
- **489** (`code`, security) - **`POST /product/api/abandoned-cart/test-email` mails the buyer named in the request body, not the operator.** Route at `abandoned-cart.routes.ts:39`; handler `sendTestAbandonedCartEmail` at `abandoned-cart.ts:227`: `const { userId } = req.body`, `getAbandonedCarts(0)` to find that cart, then `sendAbandonedCartEmail`. **The defect:** the register's reason said the operator sends the reminder to themselves, which the handler does not do, and the same missing per-buyer and per-operator caps as 487 apply. **Fix:** the same two caps as 487; if the route is meant to test delivery, it should send to the operator's own address rather than to a buyer the body names. **Test:** as 487, plus a body naming a buyer asserts the send goes out once and the second call inside the window refuses. **Owner:** unassigned, the maintainer dispatches.
- **490** (`code`, security) - **`POST /product/api/abandoned-cart/test-processing` runs the real batch and sends real emails.** Route at `abandoned-cart.routes.ts:47`; handler `testAbandonedCartProcessing` at `abandoned-cart.ts:624`, which calls `processAbandonedCarts()` and audits `emailsSent: result.sent`. **The defect:** the register's reason called it a dry run; it is not one, and it carries 488's defect as well. **Fix:** one run per window, and if a dry run is what the route is for, the batch needs a mode that counts without sending. **Test:** as 488, plus a dry-run mode asserting no send call. **Owner:** unassigned, the maintainer dispatches.
- **491** (`code`, security) - **`POST /product/api/abandoned-cart/trigger/:userId` mails one buyer a real reminder from the path.** Route at `abandoned-cart.routes.ts:42`; handler `triggerAbandonedCartEmailForUser` at `abandoned-cart.ts:278`. **The defect:** 200 a minute per address is 200 emails a minute, and nothing caps how often one buyer is written to. **Fix:** the per-buyer and per-operator caps of 487. **Test:** as 487. **Owner:** unassigned, the maintainer dispatches.

Rows 487-491 added at this stamp; next free row number: 492.

## Row 492, filed on the admin log socket cut (#1995): two doors in one gateway, two orders of refusal

- **492** (`code`) - **The gateway's two upgraded doors fail in opposite orders, so what a socket test can claim depends on which door it is testing.** The chat door accepts the upgrade first and checks the session after it: `apps/chatting-service/src/main.ts:56` hands the connection to `createWebSocketServer`, which is `new WebSocketServer({ server })` at `apps/chatting-service/src/websocket.ts:180`, and the session check inside the connection handler closes with 4001 when it fails (`:271` for a refused handshake, `:301` for a session that died). The log door checks first and accepts after: `apps/logger-service/src/main.ts:51` is the upgrade handler, it awaits the admin identity, writes its own `HTTP/1.1 401 Unauthorized` (`:63`) instead of a 101, and only then reaches `wsServer.handleUpgrade` (`:68`). **The consequence, which is the part worth writing down:** on the chat door a 101 proves the service answered and a close code says why it refused; on the log door a 101 proves an admin session existed, and a refusal never produces a socket at all, so the only browser-side assertion available there is that the socket stayed open. Anyone writing the next socket test will reach for the chat door's pattern, and it will not work on the other one. The same asymmetry has a timing half: the log door re-checks a connected socket about once a minute (`apps/logger-service/src/main.ts:77`, the interval set at `:100`), so "it stayed open" only holds inside that window or with a token that is still live, and a test that waits longer, or logs in with a token about to expire, sees a close that has nothing to do with the upgrade. **Owner:** unassigned, the maintainer dispatches.

Row 492 added at this stamp; next free row number: 493.
