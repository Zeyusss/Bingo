// What a thread may render, given whatever the server stored.
//
// Two writers refuse a body that is not text - the socket's shape check
// (message_not_text) and the Kafka consumer's isValidMessage - so a message sent
// today is a string. A row written before either existed, or by a raw write, is
// still returned by the read, and both inboxes assumed text: `content.match(...)`
// on an object throws, React unmounts the tree, and the reader loses the whole
// thread because of one bad row rather than that row alone.
//
// So the render guards itself, once, here. A message that is not text costs that
// message instead of the whole conversation, and the rest of the thread stays
// readable.
export const messageText = (value: unknown): string => (typeof value === "string" ? value : "");

// What a bubble shows. A body that is not text is not left empty: an empty bubble
// with a timestamp reads as a bug, because the reader cannot tell a message that
// was empty from one that was lost or an image that failed to load - and it is the
// row they are most likely to ask about. One muted line answers the question
// instead of raising it.
export const UNSHOWABLE = "This message can't be shown";

export const messageBody = (...values: unknown[]): string => {
  for (const value of values) {
    if (typeof value === "string" && value !== "") return value;
  }
  return UNSHOWABLE;
};

const IMAGE_URL = /\.(jpeg|jpg|gif|png|webp)$/i;

/** Whether this message's body is an image URL rather than a sentence. */
export const isImageMessage = (value: unknown): boolean =>
  typeof value === "string" && IMAGE_URL.test(value);
