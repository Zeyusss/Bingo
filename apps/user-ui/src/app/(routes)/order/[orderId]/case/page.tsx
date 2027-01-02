"use client";

// The buyer's side of a case (row 831).
//
// Before this page the buyer had no surface at all: the ask route, the case
// route and the eligibility rules were all real, and nothing in the buyer's app
// called them. Every sentence here is the state machine's own - no promised
// window and no promised outcome. There is exactly one thing a buyer can do once a case
// exists: add a note to it (ruled 18 Dec). The field is drawn only in the states the route
// accepts a note in, so its label is true wherever it renders rather than explaining itself
// where it is not.
import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import {
  caseHandPayoutAnswer,
  refundLine,
  refundStatusOf,
  type RefundStatus,
} from "apps/user-ui/src/shared/refund-status";
import { ledgerNamesAPayer } from "@packages/utils/refund-copy";
import { refundLineFor } from "@packages/utils/refund-copy";
// The case row's refund words are not the order's, and a cash order has no order
// refund status at all, so the cash money line is read from the copy module that
// owns both vocabularies rather than mapped across here.
import {
  REFUSAL_FOLLOW_UP_HREF,
  REFUSAL_FOLLOW_UP_LEAD,
  REFUSAL_FOLLOW_UP_LINK,
  caseCashRefundLineFor,
  noRefundOrderLine,
} from "@packages/utils/refund-copy";
import { isCashOnDelivery } from "@packages/utils/payment-method";
// The same minimum the route refuses under, so the counter here and the refusal there are one rule.
import { CASE_NOTE_MIN_CHARS } from "@packages/utils/case-note";
import { closedCaseSentence, decidedCaseSentence } from "@packages/utils/case-closed-sentence";
import { REOPEN_REQUEST_WINDOW_DAYS } from "@packages/utils/case-reopen-request";
import { CASE_NOTE_ACCEPTING_STATUSES } from "@packages/utils/case-status";
// The zone the buyer lives in, named once for the whole app rather than here.
import { MARKETPLACE_TIME_ZONE } from "@packages/utils/day-window";
import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "react-hot-toast";

type HelpState = {
  helpRequest: any;
  openCase: any;
  canOpenCase: boolean;
  reason: string | null;
  unlockAt: string | null;
  // Written by the server beside the reason, so this page shows the one copy.
  reasonSentence?: string | null;
  // The last day the case window is open on this order (row 221). The server computes
  // it with the same rule that refuses the case, so the date printed here and the date
  // enforced there are one fact.
  closesAt?: string | null;
  // The other clock, and the only one on an order with no delivery date to count from: 180
  // days after placement, the instant the gate refuses a case on. Read from the same server
  // rule that enforces it.
  refundLimitAt?: string | null;
};

// Every date on this page is a day in the buyer's life, not a day in UTC.
//
// Formatting in UTC printed the wrong day whenever an instant fell between 22:00 and 24:00
// UTC, which is 00:00-02:00 in Cairo: a cap instant of 30 June at 23:30Z is 1 July to the
// buyer reading it, and the page said 30 June while the window was still open, so a buyer
// in Cairo gave up a day they still had. The window's own arm is day-normalized and cannot
// move, but the cap arm and every stored timestamp here can, so the zone is the buyer's.
const dateWords = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", {
    timeZone: MARKETPLACE_TIME_ZONE,
    day: "numeric",
    month: "short",
    year: "numeric",
  });

// The four states a case can be in, in the words the state machine supports.
// "decided" and "closed" are not the same thing: a decided case has had its
// decision and can still be reopened by an admin, a closed one cannot be moved
// by the buyer at all.
// The decision names its outcome, because "decided" alone tells the buyer
// nothing about what was decided. No amount and no timing: the money's own state
// is read from the refund rows, not from this screen.
const caseSentence = (
  status: string,
  outcome?: string | null,
  amountMinor?: number | null,
  reasonCode?: string | null,
  sellerMessagedAt?: string | null,
  closeReason?: string | null
): string => {
  switch (status) {
    case "open":
      return "Your case is open. An admin will look at it before anything is decided.";
    case "awaiting_seller":
      // The seller may already have written, and a buyer reading "we asked the
      // seller for an answer" while the seller is in the chat asking them a
      // question reads it as being ignored. A message is not an answer, so the
      // sentence that says they wrote says that too, and the one that does not
      // know claims nothing either way: it is true whether or not they wrote.
      //
      // The stamp is written only when the message could name one waiting case
      // (a conversation is per pair, not per order), so a buyer with two cases
      // open at the same shop gets the second sentence rather than a claim about
      // a case the message may not be about.
      return sellerMessagedAt
        ? "We have asked the seller for an answer. The seller has written to you in the conversation, and that is a question, not their answer. They have 48 hours to decide."
        : "We have asked the seller for an answer. They have 48 hours to decide, and anything they say in the conversation is a question, not their answer.";
    case "decided":
      // A decided row with no outcome is still decided - the sentence below is true of it - but
      // the decision's own sentence would be a claim about an outcome the row does not carry, so
      // the copy module refuses it rather than guessing.
      return outcome ? decidedCaseSentence(outcome, amountMinor, reasonCode) : "Your case has been decided.";
    case "closed":
      return closedCaseSentence({ outcome, amountMinor, reasonCode, closeReason });
    default:
      return "This case is with our team.";
  }
};

// Whether the window the server answered with has already closed.
//
// Read from the date, not from the refusal's reason. The rule answers a date whenever one
// can be counted from, so a buyer waiting on a carrier has a deadline running just as much
// as one who can open a case today, and the page must not decide by hand which refusals
// are worth a date. The tense is the only thing the date decides.
const windowHasPassed = (closesAt: string): boolean => new Date(closesAt).getTime() < Date.now();

// The last day the window is open, in the buyer's own terms.
//
// Read from the server's closesAt and never computed here: the number is the rule's own, so
// a change to the window moves this line with it. It prints wherever the rule returns a
// date and nowhere it returns null, which is the rule's own answer to "is there anything to
// count from". A buyer who has already ordered can open this screen days later, so the
// closed window is a sentence with the date in it and not an empty space.
const deadlineLine = (help: HelpState | null): string | null => {
  if (help?.closesAt) {
    const date = dateWords(help.closesAt);
    return windowHasPassed(help.closesAt)
      ? `The last day to open one was ${date}.`
      : `The last day to open one is ${date}.`;
  }
  // No window to count from - an order with no estimate and nothing delivered - so the only
  // clock is the 180-day limit, and the sentence names it rather than printing nothing. The
  // date is the server's, from the same function the gate refuses on.
  if (help?.refundLimitAt) return limitSentence(help.refundLimitAt);
  return null;
};

// The windowless sentence, once for both helpers below.
//
// It was copied into each of them, identical but for nothing, so an edit to one would have left
// the other saying something else on the same screen. The wording is the order page's - "after
// you ordered" - because the reader is the buyer on both screens and "placed" is the platform's
// word for what the buyer did.
const limitSentence = (iso: string): string => {
  const date = dateWords(iso);
  // No claim about the delivery date, for the reason the order page's copy gives: the server
  // nulls closesAt both for a spent window and for one it cannot count, and this sentence used
  // to assert the second on both. The 180-day limit is true either way, and it is the server's.
  return windowHasPassed(iso)
    ? `A case could be opened until ${date}, 180 days after you ordered.`
    : `A case can be opened until ${date}, 180 days after you ordered.`;
};

// The same two clocks, in the words this screen uses before a buyer has asked. Kept apart
// from `deadlineLine` because the sentence a buyer reads while a case is not yet on the
// table is a different sentence; the dates underneath are the server's in both.
const preAskDeadline = (help: HelpState | null): string | null => {
  if (help?.closesAt) {
    return windowHasPassed(help.closesAt)
      ? `A case could be opened until ${dateWords(help.closesAt)}.`
      : `A case can be opened until ${dateWords(help.closesAt)}.`;
  }
  if (help?.refundLimitAt) return limitSentence(help.refundLimitAt);
  return null;
};

const page = () => {
  const params = useParams();
  const orderId = params.orderId as string;

  const [help, setHelp] = useState<HelpState | null>(null);
  const [orderCase, setOrderCase] = useState<any>(null);
  // The case's own log, as the case read returns it: the buyer's notes are entries on it,
  // so the page shows what the buyer wrote from the read it already made.
  const [caseEvents, setCaseEvents] = useState<any[]>([]);
  const [noteText, setNoteText] = useState("");
  const [noteSending, setNoteSending] = useState(false);
  // The ledger's answer about who paid this case's refund, from the case route's response root - not
  // from the case document, which does not carry it. `undefined` is a read that did not answer, and it
  // is not the same as "nobody paid".
  const [handPayoutRecorded, setHandPayoutRecorded] = useState<boolean | undefined>(undefined);
  // The buyer's one request to look at a decided case again: the read's own view of it, what they
  // are writing, and whether that write is in flight. The rules are the route's - this screen draws
  // the form only when the read says the door is open, so it cannot offer one the route refuses.
  const [reopenRequest, setReopenRequest] = useState<any>(null);
  const [reopenNote, setReopenNote] = useState("");
  const [reopenSending, setReopenSending] = useState(false);
  // The evidence the approved shape asks for: one request, with new evidence attached. The route
  // has taken up to six photos since it landed; this screen had nowhere to put one, so the request
  // it produced carried photoCount 0 by construction.
  const [reopenPhotos, setReopenPhotos] = useState<{ fileId: string; path: string; url: string }[]>([]);
  const [reopenUploading, setReopenUploading] = useState(false);
  // The order's own refund state, so this screen and the order page cannot read
  // the same money two ways.
  const [order, setOrder] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // A case read that failed is its own state, not the absence of a case. Folding it into
  // orderCase = null is what let the page fall through to the ask arms and tell a buyer with
  // a case that they had never asked the seller - the sentence this screen exists to stop
  // saying. Measured live: a 500, a 429 and a 404 all rendered that sentence.
  const [caseLoadError, setCaseLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [opening, setOpening] = useState(false);
  // The photos uploaded for the case the buyer is about to open. They go up before the
  // case exists, because a case cannot be created with a photo it does not have yet, and
  // the open call then refers to them by id. Kept here so a refusal does not cost the
  // buyer their uploads.
  const [photos, setPhotos] = useState<{ fileId: string; path: string; url: string }[]>([]);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setCaseLoadError(null);
    // The two reads are taken together and the case fetch is decided afterwards. In a chain
    // of two independent promises the decision depended on which one resolved first, and the
    // order's own support answer - which is the one that knows a case exists, because it is
    // read from order_cases - arrived too late to be asked.
    Promise.all([
      axiosInstance
        .get(`/order/api/get-order-details/${orderId}`)
        .then((res) => ({ order: res.data?.order ?? null }))
        .catch(() => ({ order: null })),
      axiosInstance
        .get(`/order/api/help-request/${orderId}`)
        .then((res) => ({ data: res.data ?? null, error: null as any }))
        .catch((error: any) => ({ data: null, error })),
    ])
      .then(async ([orderRead, helpRead]) => {
        if (cancelled) return;
        setOrder(orderRead.order);
        if (helpRead.error) {
          const status = helpRead.error?.response?.status;
          setLoadError(
            status === 401
              ? "Sign in to see this order."
              : status === 403
                ? "This order is not on your account."
                : status === 404
                  ? "We could not find this order."
                  : "Could not load this order. Try again."
          );
          return;
        }
        const res = { data: helpRead.data };
        const state: HelpState = {
          helpRequest: res.data?.helpRequest ?? null,
          openCase: res.data?.openCase ?? null,
          canOpenCase: Boolean(res.data?.canOpenCase),
          reason: res.data?.reason ?? null,
          unlockAt: res.data?.unlockAt ?? null,
          reasonSentence: res.data?.reasonSentence ?? null,
          closesAt: res.data?.closesAt ?? null,
          // The other clock, read beside the window and from the same server rule the gate
          // refuses on. It is what the page prints when there is no window to print.
          refundLimitAt: res.data?.refundLimitAt ?? null,
        };
        setHelp(state);
        // The case is read when anything says one exists, and its own read is what decides
        // the words: a case that moved on between the reads is described by the later one.
        // A decided or closed case is not in the route's openCase (that read only matches
        // open and awaiting_seller), but the request carries caseOpenedAt, so the case is
        // fetched from that and the outcome sentences can render.
        //
        // The third arm is the one this screen was missing: the order's support answer is
        // read from order_cases, and it says "view_case" for a case the request table knows
        // nothing about. Without it a buyer one click from "You've already reported a
        // problem" was told they had not asked the seller.
        const supportSaysCase =
          orderRead.order?.orderSupport?.action === "view_case" ||
          Boolean(orderRead.order?.orderSupport?.caseState);
        if (state.openCase?.id || state.helpRequest?.caseOpenedAt || supportSaysCase) {
          try {
            const caseRes = await axiosInstance.get(`/order/api/cases/${orderId}`);
            if (!cancelled) {
              setOrderCase(caseRes.data?.case ?? null);
              setCaseEvents(Array.isArray(caseRes.data?.events) ? caseRes.data.events : []);
              setHandPayoutRecorded(caseHandPayoutAnswer(caseRes.data));
              setReopenRequest(caseRes.data?.reopenRequest ?? null);
            }
          } catch (error: any) {
            if (cancelled) return;
            const status = error?.response?.status;
            // A 404 on its own says the case the request named is gone, and the request's own
            // copy of it is the best this page has. Everything else is a read that failed -
            // including a 404 behind a support answer that says a case exists, because then
            // the two reads disagree and the page cannot say which one to believe. A failed
            // read says so; it never falls through to the ask arms, whose sentences are about
            // a state nobody read.
            if (status === 404 && !supportSaysCase && state.openCase) {
              setOrderCase(state.openCase);
              // The request's own copy of the case has no ledger answer behind it, so this page names
              // no payer until a case read answers.
              setHandPayoutRecorded(undefined);
            } else {
              setCaseLoadError("We could not load your case. Try again.");
            }
          }
        } else if (!cancelled) {
          setOrderCase(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [orderId, reloadKey]);

  // The order's refund status, and the case's own when the order has none: a cash
  // order never gets one from refundStatusOf, and for cash the money is settled by
  // hand, so its state matters more rather than less.
  // The buyer's own entries on the case log, and whether this state takes another one. Both
  // come from what the case read returned, so a page opened before a decision still shows the
  // field until the read that follows the decision says otherwise.
  const buyerNotes = (caseEvents ?? []).filter((event: any) => event?.kind === "buyer_note");
  const noteAccepting = (CASE_NOTE_ACCEPTING_STATUSES as readonly string[]).includes(String(orderCase?.status ?? ""));

  const caseRefundStatus = orderCase?.refundStatus;
  const refundState: RefundStatus | null =
    (order ? refundStatusOf(order) : null) ??
    (caseRefundStatus === "refunded" || caseRefundStatus === "pending" || caseRefundStatus === "manual"
      ? caseRefundStatus
      : null);

  // A cash order never gets a refund status of its own - refundStatusOf answers
  // null for one on purpose - so the case row is the only place its money is
  // described. The case row does not speak the order's vocabulary either: it says
  // manual_pending, manual_settled, refunded or failed, and the first two are not
  // values the order can hold. Read through the copy module's own map rather than
  // mapped across, because "manual_pending" is a hand-over that is still owed and
  // "manual_settled" is one that already happened, and the card sentence for
  // either describes a mechanism a cash order never went through.
  // The cash voice's `manual_settled` line is the paid sentence, so the ledger decides whether this
  // page may print it - on either method. A case that settled with no hand payout behind it says
  // nothing here rather than naming a payer: the two closes that set `manual_settled` without paying
  // anyone (the lost-chargeback close and the provider-paid close) are exactly the ones a buyer must
  // not be told we paid (row 2617).
  const payerNamed = ledgerNamesAPayer(handPayoutRecorded);
  const cashRefundLine =
    order && isCashOnDelivery(order.paymentMethod) && (caseRefundStatus !== "manual_settled" || payerNamed)
      // The figure the case records as still owed, so the sentence follows the money rather than the
      // status (row 974). `undefined` when the payload does not carry it, which keeps the
      // status-only sentence this page printed before.
      ? caseCashRefundLineFor(caseRefundStatus, orderCase?.refundOwedMinor)
      : null;
  // The window the order page reads, read the same way here. Both windows fold to `refund_pending`,
  // and the one where a person owes the money is `manual_pending` on the row or on the case - so a
  // card row in that window was printing the provider sentence, one screen away from the order page
  // that had just stopped doing it. The sentences come from the copy module's own arms rather than a
  // second mapping: `manual_pending` is the owed hand sentence, `manual_settled` the settled one.
  const refundHandPaid =
    order?.refundStatus === "manual_pending" || caseRefundStatus === "manual_pending";
  // Only when the ledger names a payer. `manual_settled` alone is a settled refund, not a hand
  // payout, and this sentence is the one that claims a person sent the money.
  const refundSettledByHand = caseRefundStatus === "manual_settled" && payerNamed;
  const refundSentence: string | null =
    cashRefundLine ??
    (refundHandPaid
      ? refundLineFor("manual_pending")
      : refundSettledByHand
        ? refundLineFor("manual_settled")
        : refundState
          ? refundLine(refundState)
          : null);

  // The reason the case carries is the one the buyer chose when they messaged the seller;
  // the open route copies it off the request. The photo rule keys on it, and the rule is
  // the route's, not this screen's - the form only says it first.
  const caseReason = String(help?.helpRequest?.type ?? "");
  const photoRequired = caseReason === "damaged" || caseReason === "not_as_described";
  const photoMissing = photoRequired && photos.length === 0;

  // The upload path, shared by the two places a buyer attaches evidence: opening a case, and the one
  // ask after a decision. The route stores a batch together and gives back what it stored, so both
  // callers get the same handles.
  const storePhotos = async (files: File[]): Promise<{ fileId: string; path: string; url: string }[]> => {
    if (files.length === 0) return [];
    // One request for the whole batch: the route stores them together, so it can give back
    // what it stored when one of them fails. Uploading them one at a time left the earlier
    // files in the store with nothing here able to remove them.
    // A data URL is what the upload route takes, the same shape the rest of the app uses.
    let asDataUrls: string[] = [];
    try {
      asDataUrls = await Promise.all(
        files.map(
          (file) =>
            new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result ?? ""));
              reader.onerror = () => reject(new Error("read failed"));
              reader.readAsDataURL(file);
            }),
        ),
      );
    } catch {
      toast.error("That photo could not be read. Try another one.");
      return [];
    }
    try {
      const res = await axiosInstance.post(`/order/api/cases/photos`, {
        files: asDataUrls.map((file, index) => ({ file, fileName: files[index]?.name ?? "" })),
      });
      const stored: { fileId?: string; path?: string }[] = Array.isArray(res.data?.photos) ? res.data.photos : [];
      return stored
        .map((photo, index) => ({ fileId: String(photo?.fileId ?? ""), path: String(photo?.path ?? ""), url: asDataUrls[index] ?? "" }))
        .filter((photo) => photo.fileId && photo.path);
    } catch (error: any) {
      if (!(error as any)?.__timeoutToastShown) {
        toast.error(error?.response?.data?.message || "That photo could not be added. Try again.");
      }
      return [];
    }
  };

  const addPhotos = async (files: File[]) => {
    if (files.length === 0) return;
    setUploadingPhoto(true);
    try {
      const stored = await storePhotos(files);
      setPhotos((current) => [...current, ...stored]);
    } finally {
      setUploadingPhoto(false);
    }
  };

  // A note on the case the buyer already has. The route refuses a closed case with its own
  // sentence, and this page does not draw the field there, so the refusal a buyer reads is
  // the route's rather than one written here and kept in step by hand.
  const addNote = async () => {
    const text = noteText.trim();
    if (!text || noteSending) return;
    try {
      setNoteSending(true);
      const res = await axiosInstance.post(`/order/api/cases/${orderId}/note`, { message: text });
      setCaseEvents(Array.isArray(res.data?.events) ? res.data.events : []);
      setNoteText("");
      toast.success("Added to your case.");
    } catch (error: any) {
      if (!(error as any)?.__timeoutToastShown) {
        toast.error(error?.response?.data?.message || "That note could not be added. Try again.");
      }
    } finally {
      setNoteSending(false);
    }
  };

  // The one ask. The route owns the window, the one-per-case rule and the evidence requirement, so a
  // refusal here is the route's sentence rather than a second copy of the rule on this screen.
  const askForReopen = async () => {
    const text = reopenNote.trim();
    if (!text || reopenSending) return;
    try {
      setReopenSending(true);
      await axiosInstance.post(`/order/api/cases/${orderId}/reopen-request`, {
        note: text,
        photos: reopenPhotos.map(({ fileId, path }) => ({ fileId, path })),
      });
      setReopenNote("");
      setReopenPhotos([]);
      toast.success("Sent to an admin.");
      setReloadKey((key) => key + 1);
    } catch (error: any) {
      if (!(error as any)?.__timeoutToastShown) {
        toast.error(error?.response?.data?.message || "That request could not be sent. Try again.");
      }
    } finally {
      setReopenSending(false);
    }
  };

  const openCase = async () => {
    if (photoMissing) {
      toast.error(
        "Add at least one photo of the item: for damage or an item that is not as described, the photo is what an admin decides on.",
      );
      return;
    }
    try {
      setOpening(true);
      await axiosInstance.post(`/order/api/cases`, {
        orderId,
        photos: photos.map(({ fileId, path }) => ({ fileId, path })),
      });
      toast.success("Your case is open.");
      setReloadKey((key) => key + 1);
    } catch (error: any) {
      if (!(error as any)?.__timeoutToastShown) {
        toast.error(error?.response?.data?.message || "Could not open a case. Try again.");
      }
      // The uploads went up before the case existed, and the route gives them back when
      // it does not create one - every refusal, not only a failed insert. So this page
      // must not keep showing photos the server has already removed: a handle here is a
      // promise that the file is still there, and the next open would store a path to a
      // deleted file. Dropping the selection says what is true, and attaching again is
      // one tap.
      setPhotos([]);
      // A refusal here is the server telling this page its copy of the order is
      // old, so read it again rather than leave a button on a state that moved.
      setReloadKey((key) => key + 1);
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="max-w-3xl mx-auto px-4 py-8">
      <div className="mb-6 flex items-center justify-between">
        {/* The heading follows the state: before a case exists this is a request. A case read
            that FAILED is not "no case" - saying "Your request" over "We could not load your
            case" would tell a buyer their case does not exist, which is the same accusation the
            body sentence was fixed to stop making. So the failed read keeps the case's word. */}
        <h1 className="text-2xl font-semibold text-gray-800">
          {orderCase || caseLoadError ? "Your case" : "Your request"}
        </h1>
        <Link href={`/order/${orderId}`} className="text-sm text-blue-600 underline">
          Back to the order
        </Link>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-gray-600">
          <Loader2 className="w-4 h-4 animate-spin" />
          Loading...
        </div>
      ) : loadError ? (
        <p className="text-sm text-red-600">{loadError}</p>
      ) : caseLoadError ? (
        // Before the case card and before every ask arm: the one thing this screen must not do
        // with a read it could not make is describe the state it failed to read.
        <div className="rounded-lg border border-gray-200 bg-white p-4">
          <p className="text-sm text-red-600">{caseLoadError}</p>
          <button
            type="button"
            onClick={() => setReloadKey((key) => key + 1)}
            className="mt-3 text-sm text-blue-600 underline"
          >
            Try again
          </button>
        </div>
      ) : orderCase ? (
        <div className="rounded-lg border border-gray-200 bg-white p-4">
          <p className="text-sm text-gray-800">
            {caseSentence(String(orderCase.status), orderCase.decisionOutcome, orderCase.decisionAmountMinor, orderCase.reasonCode, orderCase.sellerMessagedAt, orderCase.closeReason)}
            {orderCase.decisionOutcome === "no_refund" ? (
              // A refusal is the one decision that leaves the buyer with nothing to do
              // about it, so it carries the same offer, in the same words and to the
              // same page, as the order page's own refusal line.
              <>
                {" "}
                {REFUSAL_FOLLOW_UP_LEAD}{" "}
                <Link href={REFUSAL_FOLLOW_UP_HREF} className="text-blue-600 underline whitespace-nowrap">
                  {REFUSAL_FOLLOW_UP_LINK}
                </Link>
                .
              </>
            ) : null}
          </p>
          {orderCase.decisionOutcome === "no_refund" && noRefundOrderLine(orderCase.reasonCode) ? (
            // Not printed under every refusal: the reason says what happened to the
            // order, and one of the reasons says it was changed.
            <p className="mt-2 text-sm text-gray-700">{noRefundOrderLine(orderCase.reasonCode)}</p>
          ) : null}
          {orderCase.decidedAt ? (
            <p className="mt-2 text-xs text-gray-500">Decided on {dateWords(orderCase.decidedAt)}.</p>
          ) : null}
          {orderCase.decidedAt && reopenRequest ? (
            <div className="mt-4 border-t border-gray-100 pt-3">
              {reopenRequest.request ? (
                // The answer, in the route's own sentence: accepted, still waiting, or refused with
                // the admin's reason. A buyer who asked a question is owed the answer they were given.
                <p className="text-sm text-gray-800">{reopenRequest.request.answer}</p>
              ) : reopenRequest.canRequest ? (
                <>
                  <p className="text-sm text-gray-800">
                    Something changed since this decision? You can ask for the case to be looked at again
                    once, within {REOPEN_REQUEST_WINDOW_DAYS} days of the decision, and an admin decides
                    whether it reopens.
                  </p>
                  {reopenRequest.window?.endsAt ? (
                    <p className="mt-1 text-xs text-gray-600">
                      You can ask until {dateWords(reopenRequest.window.endsAt)}.
                    </p>
                  ) : null}
                  <label htmlFor="reopen-note" className="mt-3 block text-sm font-medium text-gray-800">
                    What is new?
                  </label>
                  <textarea
                    id="reopen-note"
                    value={reopenNote}
                    onChange={(event) => setReopenNote(event.target.value)}
                    rows={3}
                    className="mt-1 w-full rounded-md border border-gray-300 p-2 text-sm"
                    placeholder="What changed, or what you found out since the decision"
                  />
                  {/* The evidence, on the one ask. The route takes up to six; this offers the same
                      picker the case-open form uses, so a buyer who has a photo of what changed can
                      attach it rather than describing it. */}
                  <label className="mt-3 block text-sm font-medium text-gray-800" htmlFor="reopen-photo">
                    Photos of what changed (optional)
                  </label>
                  <input
                    id="reopen-photo"
                    type="file"
                    accept="image/*"
                    multiple
                    disabled={reopenUploading || reopenSending || reopenPhotos.length >= 6}
                    onChange={async (event) => {
                      const files = Array.from(event.target.files ?? []).slice(0, 6 - reopenPhotos.length);
                      event.target.value = "";
                      if (files.length === 0) return;
                      setReopenUploading(true);
                      try {
                        const stored = await storePhotos(files);
                        setReopenPhotos((current) => [...current, ...stored].slice(0, 6));
                      } finally {
                        setReopenUploading(false);
                      }
                    }}
                    className="mt-1 text-sm"
                  />
                  {reopenPhotos.length > 0 ? (
                    <div className="mt-2 flex flex-wrap gap-2" data-testid="reopen-photos">
                      {reopenPhotos.map((photo) => (
                        <img
                          key={photo.fileId}
                          src={photo.url}
                          alt="What you attached"
                          className="h-16 w-16 rounded border border-gray-200 object-cover"
                        />
                      ))}
                    </div>
                  ) : (
                    <p className="mt-1 text-xs text-gray-500">
                      {reopenUploading ? "Adding your photo..." : "A photo is the clearest evidence; a note alone is allowed."}
                    </p>
                  )}
                  <button
                    type="button"
                    onClick={askForReopen}
                    disabled={!reopenNote.trim() || reopenSending}
                    className="mt-2 rounded-md bg-blue-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
                  >
                    {reopenSending ? "Sending..." : "Ask for another look"}
                  </button>
                </>
              ) : reopenRequest.refusalSentence ? (
                // Why the door is shut, in the rule's words: the window, or the one ask already
                // used. Not drawn as an error - the buyer did nothing wrong.
                <p className="text-sm text-gray-600">{reopenRequest.refusalSentence}</p>
              ) : null}
            </div>
          ) : null}
          {/* The decision is a fact; whether the money moved is another, and the
              line is the same one the order page prints for the same status. */}
          {orderCase.decisionOutcome && refundSentence ? (
            <p className="mt-2 text-sm text-gray-700">Refund: {refundSentence}</p>
          ) : null}
          {orderCase.openedAt ? (
            <p className="mt-2 text-xs text-gray-500">Opened on {dateWords(orderCase.openedAt)}.</p>
          ) : null}
          {buyerNotes.length ? (
            <div className="mt-4 border-t border-gray-100 pt-3">
              <p className="text-xs font-medium text-gray-600">What you added to this case</p>
              {buyerNotes.map((note: any, index: number) => (
                <p key={note.id ?? index} className="mt-2 text-sm text-gray-800 whitespace-pre-line">
                  {note.note}
                  {note.at ? <span className="ml-2 text-xs text-gray-500">{dateWords(note.at)}</span> : null}
                </p>
              ))}
            </div>
          ) : null}
          {noteAccepting ? (
            <div className="mt-4 border-t border-gray-100 pt-3">
              <label htmlFor="case-note" className="text-sm font-medium text-gray-800">
                Add something to this case
              </label>
              {/* True in every state the field is drawn in: open, awaiting the seller, and
                  decided with the money still in play. It names what the note is, not what
                  the case will do with it. */}
              <p className="mt-1 text-xs text-gray-600">
                Anything you add here goes on the case itself, and the seller and our team see it.
              </p>
              <textarea
                id="case-note"
                value={noteText}
                onChange={(event) => setNoteText(event.target.value)}
                rows={3}
                className="mt-2 w-full rounded-md border border-gray-300 p-2 text-sm"
              />
              <div className="mt-2 flex items-center justify-between">
                <span className="text-xs text-gray-500">
                  {noteText.trim().length}/{CASE_NOTE_MIN_CHARS}
                </span>
                <button
                  type="button"
                  onClick={addNote}
                  disabled={noteSending || noteText.trim().length < CASE_NOTE_MIN_CHARS}
                  className="rounded-md bg-blue-600 px-3 py-1.5 text-sm text-white disabled:opacity-50"
                >
                  {noteSending ? "Adding..." : "Add to case"}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : !help?.helpRequest ? (
        // Nothing has been asked, so there is nothing about cases to say. The
        // order page is where an ask starts.
        <div>
          <p className="text-sm text-gray-700">You have not asked the seller about this order.</p>
          {/* The sentence the route answers this state with states the rule and names no control,
              because it prints on the order page beside the message button too. Here there is no
              such button, so the move is named where the buyer is standing: a link, not a phrase. */}
          <p className="mt-2 text-sm text-gray-700">
            <Link href={`/order/${orderId}`} className="text-blue-600 underline">
              Message the seller from your order page
            </Link>
            .
          </p>
          {preAskDeadline(help) ? (
            // Before the ask, the deadline is still running: the buyer who has not
            // messaged the seller yet is the one the date matters most to. The tense is
            // the date's, so a buyer who comes back after it has passed is not told a
            // window is open when it is not - and when there is no window, the hard limit
            // is the clock that is named instead of nothing.
            <p className="mt-2 text-sm text-gray-700">{preAskDeadline(help)}</p>
          ) : null}
        </div>
      ) : help.canOpenCase ? (
        <div className="rounded-lg border border-gray-200 bg-white p-4">
          <p className="text-sm text-gray-800">
            The seller has had their window to answer. You can open a case now.
          </p>
          {deadlineLine(help) ? (
            <p className="mt-2 text-sm text-gray-700">{deadlineLine(help)}</p>
          ) : null}
          {/* The photo rule, before the click: for damage and for an item that is not as
              described the photo is the evidence an admin decides on, so the case cannot
              open without one. For a parcel that never arrived there is nothing to
              photograph - the evidence is the tracking - so the picker is not drawn. */}
          {photoRequired ? (
            <div className="mt-3">
              <label className="block text-sm font-medium text-gray-700 mb-1" htmlFor="case-photo">
                A photo of the item
              </label>
              <input
                id="case-photo"
                type="file"
                accept="image/*"
                multiple
                disabled={uploadingPhoto || opening}
                onChange={async (event) => {
                  const files = Array.from(event.target.files ?? []);
                  await addPhotos(files);
                  event.target.value = "";
                }}
                className="text-sm"
              />
              {photos.length > 0 ? (
                <div className="mt-2 flex flex-wrap gap-2">
                  {photos.map((photo) => (
                    <img
                      key={photo.fileId}
                      src={photo.url}
                      alt="What you attached"
                      className="h-16 w-16 rounded border border-gray-200 object-cover"
                    />
                  ))}
                </div>
              ) : (
                <p className="mt-1 text-xs text-amber-700">
                  {uploadingPhoto ? "Adding your photo..." : "Add at least one photo before you open the case."}
                </p>
              )}
            </div>
          ) : null}
          <button
            onClick={openCase}
            disabled={opening || uploadingPhoto || photoMissing}
            className="mt-3 flex items-center gap-2 px-4 py-2 bg-amber-50 text-amber-700 border border-amber-200 rounded-lg hover:bg-amber-100 transition-colors text-sm font-medium disabled:opacity-50"
          >
            {opening && <Loader2 className="w-4 h-4 animate-spin" />}
            {opening ? "Opening..." : "Open a case"}
          </button>
        </div>
      ) : (
        // Waiting, and the state machine has nothing to promise. The date is
        // printed only when the server says a date is what is being waited for;
        // every other refusal is waiting on something else and gets no date.
        <div className="rounded-lg border border-gray-200 bg-white p-4">
          <p className="text-sm text-gray-800">
            You asked the seller about this order on {dateWords(help.helpRequest.createdAt)}.
          </p>
          {help.unlockAt ? (
            <p className="mt-2 text-sm text-gray-700">You can open a case on {dateWords(help.unlockAt)}.</p>
          ) : help.reasonSentence ? (
            <p className="mt-2 text-sm text-gray-700">{help.reasonSentence}</p>
          ) : null}
          {deadlineLine(help) ? (
            // Beside the refusal, whatever the refusal is: a buyer waiting on the carrier
            // or on the seller's window has the same deadline running, and the line prints
            // whenever the rule answered a date.
            <p className="mt-2 text-sm text-gray-700">{deadlineLine(help)}</p>
          ) : null}
          {help.helpRequest.sellerFirstReplyAt ? (
            // The answer itself lives in the conversation the notification opened;
            // this page only knows that one was given, and when.
            <p className="mt-2 text-sm text-gray-700">
              The seller answered on {dateWords(help.helpRequest.sellerFirstReplyAt)}.
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
};

export default page;
