// The cart store treats a failed request as "backend is down" and applies the
// change locally anyway. That is right for a network drop or a 5xx, and wrong
// for a 4xx: a rejected add (not enough stock) or a rejected remove (already
// gone) must not change what the buyer sees, or they only find out at checkout.
export type ApiError = Error & { status?: number };

export const isClientRejection = (error: unknown): boolean => {
  const status = (error as ApiError | undefined)?.status;
  return typeof status === "number" && status >= 400 && status < 500;
};

export const errorMessage = (error: unknown, fallback: string): string => {
  const message = (error as ApiError | undefined)?.message;
  return message && message.trim() ? message : fallback;
};
