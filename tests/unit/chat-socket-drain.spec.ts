import type { WebSocket } from "ws";
import {
  DRAIN_CLOSE_CODE,
  drainSockets,
  eachChatSocket,
  isDrainable,
  type ChatSocketMap,
} from "../../apps/chatting-service/src/socket-drain";

// The shutdown drain's defect was a traversal, not a missing call: it walked the
// map of users with forEach, so the callback received each user's Set of sockets
// instead of a socket. `readyState` on a Set is undefined, so no socket matched,
// nothing was closed, and the drain reported the same success either way. These
// cases drive the traversal with fake sockets, because importing the websocket
// module would connect Kafka, Prisma and Redis at load.

const OPEN = 1;
const CONNECTING = 0;
const CLOSED = 3;

type FakeSocket = WebSocket & { calls: Array<{ code?: number; reason?: string }> };

const fakeSocket = (readyState: number): FakeSocket => {
  const calls: Array<{ code?: number; reason?: string }> = [];
  return {
    readyState,
    calls,
    close(code?: number, reason?: string) {
      calls.push({ code, reason });
    },
  } as unknown as FakeSocket;
};

const mapOf = (entries: Array<[string, FakeSocket[]]>): ChatSocketMap =>
  new Map(entries.map(([userId, sockets]) => [userId, new Set(sockets)]));

describe("the rule the drain applies", () => {
  it("treats open and connecting as drainable, and closing or closed as not", () => {
    // Declared here, used by the cases below: a spec that re-declares this
    // predicate would stay green if the module dropped CONNECTING and stopped
    // closing sockets that never finished their handshake.
    expect(isDrainable(fakeSocket(OPEN))).toBe(true);
    expect(isDrainable(fakeSocket(CONNECTING))).toBe(true);
    expect(isDrainable(fakeSocket(2))).toBe(false); // CLOSING
    expect(isDrainable(fakeSocket(CLOSED))).toBe(false);
  });

  it("sends 1001 going away, so a client reconnects to another replica", () => {
    expect(DRAIN_CLOSE_CODE).toBe(1001);
  });
});

describe("walking a process's chat sockets", () => {
  it("reaches every socket, not one per user", () => {
    // Two maps (a test runs two servers against one Redis) and three sockets over
    // two users. The old traversal visited zero of them.
    const first = mapOf([
      ["user-1", [fakeSocket(OPEN), fakeSocket(OPEN)]],
      ["user-2", [fakeSocket(OPEN)]],
    ]);
    const second = mapOf([["user-3", [fakeSocket(OPEN)]]]);

    const seen: FakeSocket[] = [];
    eachChatSocket([first, second], (socket) => seen.push(socket as FakeSocket));

    expect(seen).toHaveLength(4);
  });

  it("closes the open and connecting sockets with 1001 and leaves a closed one alone", () => {
    const open = fakeSocket(OPEN);
    const connecting = fakeSocket(CONNECTING);
    const closed = fakeSocket(CLOSED);
    const map = mapOf([["user-1", [open, connecting, closed]]]);

    const drained = drainSockets([map], {
      isOpen: isDrainable,
      close: (socket) => socket.close(DRAIN_CLOSE_CODE, "server shutting down"),
    });

    expect(drained).toHaveLength(2);
    expect(open.calls).toEqual([{ code: DRAIN_CLOSE_CODE, reason: "server shutting down" }]);
    expect(connecting.calls).toEqual([
      { code: DRAIN_CLOSE_CODE, reason: "server shutting down" },
    ]);
    // A socket that has already gone is not a close to send, and it is not one to
    // terminate a second later either, so it is not in the returned list.
    expect(closed.calls).toEqual([]);
    expect(drained).not.toContain(closed);
  });

  it("keeps draining when closing one socket throws", () => {
    // A socket that is already closing throws on close(). Stopping there would
    // leave every later socket in the process open.
    const first = fakeSocket(OPEN);
    const second = fakeSocket(OPEN);
    (first as unknown as { close: () => never }).close = () => {
      throw new Error("already closing");
    };
    const map = mapOf([["user-1", [first, second]]]);

    const drained = drainSockets([map], {
      isOpen: () => true,
      close: (socket) => socket.close(DRAIN_CLOSE_CODE, "server shutting down"),
    });

    expect(drained).toEqual([first, second]);
    expect(second.calls).toEqual([
      { code: DRAIN_CLOSE_CODE, reason: "server shutting down" },
    ]);
  });
});
