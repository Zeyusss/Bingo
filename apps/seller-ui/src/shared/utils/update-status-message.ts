// What to tell a seller whose delivery update was refused.
//
// Only the route's own refusals are worth showing as they come: a 400 (the step
// it refused), a 409 (the order changed underneath) and a 422 are written for the
// seller and name what to do. Everything else reads worse than the plain
// sentence - a 403 from isSeller is the bare word "Forbidden", a 401 that
// survived a refresh is "Unauthorized ! Token Missing.", a 5xx body is the error
// middleware's "Internal Server Error", and a request that never answered has no
// body at all.
const PASSTHROUGH_STATUSES = new Set([400, 409, 422]);

export const updateStatusMessage = (error: unknown): string => {
  const response = (error as any)?.response;
  const status = response?.status;
  const serverMessage = response?.data?.message;
  if (
    PASSTHROUGH_STATUSES.has(Number(status)) &&
    typeof serverMessage === "string" &&
    serverMessage.length > 0
  ) {
    return serverMessage;
  }
  return "Failed to update status.";
};
