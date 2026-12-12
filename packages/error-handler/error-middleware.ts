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
