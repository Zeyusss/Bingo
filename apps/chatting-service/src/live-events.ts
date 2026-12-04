// Lets a controller tell open chat sockets about a change without importing
// the socket server (and everything it pulls in). The socket server registers
// how to reach a person when it starts; until then a push is a no-op, which is
// right for a process with no sockets: the next page load reads the database.
type Sender = (key: string, payload: string) => void;

let send: Sender | null = null;

export const registerLiveSender = (sender: Sender) => {
  send = sender;
};

// A socket is registered under role_id. A participant id is one account, but
// the same id can be a buyer and a seller, so both keys are tried.
export const pushToParticipants = (participantIds: string[], event: unknown) => {
  if (!send) return;
  const payload = JSON.stringify(event);
  for (const id of participantIds) {
    send(`user_${id}`, payload);
    send(`seller_${id}`, payload);
  }
};
