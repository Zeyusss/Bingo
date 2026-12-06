// What the inbox does with a frame from the chat socket.
//
// The socket answers a message that was not stored with an ERROR frame. The
// bubble the tab drew is still on screen as if it had been sent, so the frame
// has to settle that one bubble and say why. These two helpers are the whole
// decision, kept apart from the page so they can be tested without a socket.

export type SendFailure = {
  code: string;
  message: string;
  conversationId?: string;
  clientMessageId?: string;
};

const DEFAULT_FAILURE = "Your message was not sent. Try again.";

// One shape for a failed send: the server sends the reason under payload, and
// an older or bare frame carries only a message.
export const readSendFailure = (frame: any): SendFailure => {
  const payload = frame?.payload ?? frame ?? {};
  const code = typeof payload.code === "string" && payload.code ? payload.code : "unknown";
  const message =
    typeof payload.message === "string" && payload.message ? payload.message : DEFAULT_FAILURE;
  return {
    code,
    message,
    conversationId:
      typeof payload.conversationId === "string" ? payload.conversationId : undefined,
    clientMessageId:
      typeof payload.clientMessageId === "string" ? payload.clientMessageId : undefined,
  };
};

// A cached thread, split into the messages the server confirmed and the bubbles
// that are still optimistic. With a clientMessageId only that bubble failed;
// without one, every unsettled bubble in the thread is suspect and comes off,
// because leaving it on screen is what made a rejected message look sent.
export const splitOptimistic = (messages: any[], clientMessageId?: string) => {
  const kept: any[] = [];
  const failed: any[] = [];
  for (const msg of messages ?? []) {
    const isFailed = !!msg?.isOptimistic && (!clientMessageId || msg.id === clientMessageId);
    if (isFailed) failed.push(msg);
    else kept.push(msg);
  }
  return { kept, failed };
};

// The echo of a message the server stored. It settles the bubble this tab drew
// (by clientMessageId when there is one), and it keeps one entry per stored id:
// a refetch can land between the store and the frame, and the refetch on
// reconnect makes that window easy to hit.
export const applyEcho = (messages: any[], echo: any, isOwnMessage: boolean) => {
  const settled = {
    id: echo?.id,
    content: echo?.content,
    senderType: echo?.senderType,
    seen: false,
    createdAt: echo?.createdAt || new Date().toISOString(),
  };
  let next = messages ?? [];
  if (isOwnMessage) {
    next = echo?.clientMessageId
      ? next.filter((msg: any) => msg?.id !== echo.clientMessageId)
      : next.filter((msg: any) => !msg?.isOptimistic);
  }
  if (settled.id) next = next.filter((msg: any) => msg?.id !== settled.id);
  return [...next, settled];
};

// The conversation list draws its last line from the message the moment it is
// typed, so a failed send leaves the sidebar claiming it went out while the
// thread is honest. The line to put back is the newest message the server has
// confirmed in that thread.
export const lastSettledContent = (messages: any[]): string => {
  const list = messages ?? [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (msg && !msg.isOptimistic && typeof msg.content === "string") return msg.content;
  }
  return "";
};
