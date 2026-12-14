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
    return res.status(400).json({ status: 'error', message: 'Invalid id.' });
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
