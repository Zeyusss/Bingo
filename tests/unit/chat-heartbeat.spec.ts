// Row 117: a socket that dies without a close frame stays OPEN on the server, so
// presence said online indefinitely. The heartbeat is what turns that into a
// close - and it must terminate, not ping again, because terminate() is what
// runs the existing "close" handler that clears presence and the connection set.

import { startHeartbeat } from "../../apps/chatting-service/src/heartbeat";

const makeSocket = () => {
  const listeners: Record<string, () => void> = {};
  return {
    ping: jest.fn(),
    terminate: jest.fn(),
    on: jest.fn((event: string, listener: () => void) => {
      listeners[event] = listener;
    }),
    answerPong: () => listeners.pong?.(),
  };
};

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

it("pings on every tick while the peer answers", () => {
  const socket = makeSocket();
  const stop = startHeartbeat(socket, 1000);

  jest.advanceTimersByTime(1000);
  socket.answerPong();
  jest.advanceTimersByTime(1000);
  socket.answerPong();
  jest.advanceTimersByTime(1000);

  expect(socket.ping).toHaveBeenCalledTimes(3);
  expect(socket.terminate).not.toHaveBeenCalled();
  stop();
});

it("terminates a socket that stopped answering, so the close handler runs", () => {
  const socket = makeSocket();
  const stop = startHeartbeat(socket, 1000);

  // First tick pings. Nothing answers it.
  jest.advanceTimersByTime(1000);
  expect(socket.ping).toHaveBeenCalledTimes(1);
  expect(socket.terminate).not.toHaveBeenCalled();

  // Second tick finds the ping unanswered: the peer is gone.
  jest.advanceTimersByTime(1000);
  expect(socket.terminate).toHaveBeenCalledTimes(1);
  // Terminating is the close path; pinging a dead socket again would only
  // postpone the cleanup.
  expect(socket.ping).toHaveBeenCalledTimes(1);
  stop();
});

it("does not close a live client for one late pong", () => {
  const socket = makeSocket();
  const stop = startHeartbeat(socket, 1000);

  jest.advanceTimersByTime(1000);
  // The pong arrives before the next tick, which is all a slow client needs.
  socket.answerPong();
  jest.advanceTimersByTime(1000);

  expect(socket.terminate).not.toHaveBeenCalled();
  expect(socket.ping).toHaveBeenCalledTimes(2);
  stop();
});

it("stops pinging once the socket is closed", () => {
  const socket = makeSocket();
  const stop = startHeartbeat(socket, 1000);

  jest.advanceTimersByTime(1000);
  stop();
  socket.answerPong();
  jest.advanceTimersByTime(5000);

  expect(socket.ping).toHaveBeenCalledTimes(1);
  expect(socket.terminate).not.toHaveBeenCalled();
});
