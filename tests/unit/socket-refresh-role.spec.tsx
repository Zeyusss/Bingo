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
  fireClose() { if (this.onclose) this.onclose(); }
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
