import { AppError } from "./index";
import { INTERNAL_SERVER_ERROR_MESSAGE } from "./generic-messages";
import { NextFunction, Request, Response } from "express";

export const errorMiddleware = (err:Error , req:Request,res:Response,_next:NextFunction) => {
if(err instanceof AppError) {
    console.error(`Error: ${req.method} ${req.url} - ${err.message} `);

return res.status(err.statusCode).json({
    status: 'error',
    message: err.message,
    ...(err.code && { code: err.code }),
    ...(err.details && { details: err.details }),
})}
// Errors that are the caller's fault should not look like server crashes.
const anyErr = err as any;
// A wallet figure the service could not read: the request was well formed, the number behind it
// is missing, and the sentence that says so is the only thing that tells a seller their balance
// could not be read rather than that the server broke. Keyed on the code rather than the class so
// `@packages/utils/seller-ledger` stays free of this package - it is arithmetic, and every spec
// that stubs this module would otherwise have to know about it.
if (anyErr?.code === "WALLET_FIGURES_UNREADABLE" && typeof err?.message === "string") {
  // The seller reads the message; the log keeps which figure was unread and where, so the sentence
  // on the wire can be written for a person without losing the thing that made it debuggable.
  // The request id is what pairs this line with the structured record the logging middleware writes
  // (user, stack, error name), and the code is what the panel received - without both, two sellers
  // hitting the wallet at once produce lines with nothing to join them and a search for the code
  // the client saw finds nothing.
  console.error(
    `Error: ${req.method} ${req.url} [${(req as any).requestId ?? "no-request-id"}] ` +
      `WALLET_FIGURES_UNREADABLE - ${anyErr?.detail ?? err.message} `,
  );
  return res.status(409).json({
    status: "error",
    message: err.message,
    code: "WALLET_FIGURES_UNREADABLE",
  });
}
const bodyStatus = Number(anyErr?.status ?? anyErr?.statusCode);
if (anyErr?.type === "entity.parse.failed") {
    return res.status(400).json({ status: 'error', message: 'Invalid request body.' });
}
if (anyErr?.type === "entity.too.large") {
    return res.status(413).json({ status: 'error', message: 'Request body is too large.' });
}
if (anyErr?.code === "P2023") {
    // Prisma's P2023 is "inconsistent column data": a stored value the client cannot convert, so a
    // row on our side is unreadable. The four words here used to be "Invalid id.", which blamed the
    // request for a server-side data fault - the id was fine, the row was not - and the seller's
    // withdrawals panel printed it verbatim in the slot where the explanation belongs.
    //
    // It is also the branch a poisoned chat row arrives through (a `content` that is not text makes
    // `message.findMany` throw P2023), so the sentence has to be true of any row rather than of a
    // withdrawal: something on our side could not be read, and nothing on the account changed.
    // 500, not 400: the request was well formed and its id was valid - the row was broken before
    // the request arrived - so a 4xx would be the sentence and the status disagreeing about who is
    // at fault. Not 503 either: that says the service is temporarily unavailable and invites a
    // retry, and a row that cannot be converted will fail the same way until the data is repaired.
    return res.status(500).json({
      status: 'error',
      message:
        'Something on our side could not be read, so this could not be completed. Nothing has changed on your account.',
      code: 'RECORD_UNREADABLE',
    });
}
if (anyErr?.code === "P2032") {
    // Prisma's P2032 is "failed to deserialize a column": the stored value is not the type the schema
    // declares, so the row cannot be read at all. The same class as P2023 - a row on our side rather
    // than a fault in the request - and it is the shape a REQUIRED money column takes when the value
    // is missing or null. Measured on a real replica set: an absent `amountMinor` and a null one both
    // throw P2032, while a numeric string throws P2023.
    //
    // So this answers with the same RECORD_UNREADABLE vocabulary instead of falling through to the
    // generic sentence, and the sentence has to carry the part the generic one gets wrong: a row that
    // cannot be deserialized fails identically on every retry, so "try again" is advice that cannot
    // work and the repair belongs to a person. 500 rather than 4xx: the request was well formed and
    // the row was broken before it arrived.
    return res.status(500).json({
        status: 'error',
        message:
            'Something on our side could not be read, so this could not be completed. Nothing has changed on your account, and trying again will not clear it: a record has to be repaired, so please contact support.',
        code: 'RECORD_UNREADABLE',
    });
}
if (anyErr?.code === "P2025") {
    return res.status(404).json({ status: 'error', message: 'Not found.' });
}
if (anyErr?.code === "P2002") {
    return res.status(409).json({ status: 'error', message: 'Already exists.' });
}
if (bodyStatus >= 400 && bodyStatus < 500) {
    return res.status(bodyStatus).json({ status: 'error', message: 'Bad request.' });
}
console.log("Unhandled error:", err);
return res.status(500).json({
    status: 'error',
    message: INTERNAL_SERVER_ERROR_MESSAGE,
})  };
