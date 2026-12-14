/**
 * @jest-environment jsdom
 */
// The socket reconnect refreshes before it retries. These pin what that request
// now sends and that the retry cadence does not depend on how the refresh ends.
import React from "react";
import { render, cleanup, act } from "@testing-library/react";

process.env.NEXT_PUBLIC_SERVER_URL = "http://api.test";
process.env.NEXT_PUBLIC_CHATTING_wEBSOCKET_URI = "ws://chat.test";

class FakeWS {
  static instances: FakeWS[] = [];
  url: string;
  onopen: any; onclose: any; onerror: any; onmessage: any;
  constructor(url: string) {
    this.url = url;
    FakeWS.instances.push(this);
  }
  close() { if (this.onclose) this.onclose(); }
  // Defaults to the auth close: the cases in this file are about what a refresh does, and 4001
  // is the one close the server sends when the connection was refused on auth or the session died
  // (apps/chatting-service/src/websocket.ts). Cases that care about other codes pass one.
  fireClose(code = 4001) { if (this.onclose) this.onclose({ code }); }
  fireOpen() { if (this.onopen) this.onopen(); }
}
(global as any).WebSocket = FakeWS;

const fetchMock = jest.fn();
(global as any).fetch = fetchMock;

import { WebSocketProvider } from "../../apps/user-ui/src/context/web-socket-context";
import { WebSocketProvider as SellerProvider } from "../../apps/seller-ui/src/context/web-socket-context";

const flush = async () => {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
};

beforeEach(() => {
  FakeWS.instances = [];
  fetchMock.mockReset();
  jest.useFakeTimers();
});
afterEach(() => { cleanup(); jest.useRealTimers(); });

it("the buyer socket refreshes with role user", async () => {
  fetchMock.mockRejectedValue(new Error("offline"));
  render(React.createElement(WebSocketProvider, { user: { id: "u1" } }, React.createElement("div")));
  FakeWS.instances[0].fireClose();
  await flush();

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("http://api.test/api/refresh-token");
  expect(init).toMatchObject({
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
  });
  expect(JSON.parse(init.body)).toEqual({ role: "user" });
});

it("the seller socket refreshes with role seller", async () => {
  fetchMock.mockRejectedValue(new Error("offline"));
  render(React.createElement(SellerProvider, { seller: { id: "s1" } }, React.createElement("div")));
  FakeWS.instances[0].fireClose();
  await flush();

  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("http://api.test/api/refresh-token");
  expect(JSON.parse(init.body)).toEqual({ role: "seller" });
});

it("a failed refresh still retries on the same 1s, 2s, 4s backoff", async () => {
  fetchMock.mockRejectedValue(new Error("offline"));
  render(React.createElement(WebSocketProvider, { user: { id: "u2" } }, React.createElement("div")));

  FakeWS.instances[0].fireClose();
  await flush();
  act(() => { jest.advanceTimersByTime(999); });
  expect(FakeWS.instances.length).toBe(1);
  act(() => { jest.advanceTimersByTime(1); });
  expect(FakeWS.instances.length).toBe(2);

  FakeWS.instances[1].fireClose();
  await flush();
  act(() => { jest.advanceTimersByTime(1999); });
  expect(FakeWS.instances.length).toBe(2);
  act(() => { jest.advanceTimersByTime(1); });
  expect(FakeWS.instances.length).toBe(3);

  // one refresh per close, no extra requests
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("a 400 from the refresh behaves exactly like a network error", async () => {
  fetchMock.mockResolvedValue({ ok: false, status: 400, json: async () => ({ message: "Unauthorized" }) });
  render(React.createElement(WebSocketProvider, { user: { id: "u3" } }, React.createElement("div")));
  FakeWS.instances[0].fireClose();
  await flush();
  act(() => { jest.advanceTimersByTime(1000); });
  expect(FakeWS.instances.length).toBe(2);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("does not refresh when the socket closed for a reason a token cannot fix", async () => {
  // 1006 is what a browser reports when the connection failed without a close frame - a service
  // that is down, a proxy that dropped it. The token is fine, and refreshing there rotated a
  // single-use refresh token on every retry: two reconnects 10ms apart, the loser presenting the
  // token the winner had just retired, and the 400 branch clearing the cookies it was handed.
  render(<WebSocketProvider user={{ id: "buyer-1" }}>{null}</WebSocketProvider>);
  await flush();
  FakeWS.instances[0].fireClose(1006);
  await flush();

  expect(fetchMock).not.toHaveBeenCalled();
});

it("does not refresh on a forbidden-origin close either", async () => {
  render(<WebSocketProvider user={{ id: "buyer-1" }}>{null}</WebSocketProvider>);
  await flush();
  FakeWS.instances[0].fireClose(4003);
  await flush();

  expect(fetchMock).not.toHaveBeenCalled();
});

it("still retries after a close it did not refresh for", async () => {
  // The refresh is skipped, the reconnect is not: a dead service comes back without a reload.
  jest.useFakeTimers();
  try {
    render(<WebSocketProvider user={{ id: "buyer-1" }}>{null}</WebSocketProvider>);
    await flush();
    expect(FakeWS.instances).toHaveLength(1);

    FakeWS.instances[0].fireClose(1006);
    await flush();
    act(() => { jest.advanceTimersByTime(1000); });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(FakeWS.instances).toHaveLength(2);
  } finally {
    jest.useRealTimers();
  }
});
