/**
 * @jest-environment jsdom
 */
// Row 194: `attempts` was reset in `onopen`, so a connection that opened and
// dropped straight away never exhausted its retry budget - the wait stayed at
// one second and the socket reconnected forever.
//
// socket-retry-budget.spec.ts pins the shared counter. These cases pin the
// wiring, which is the part that can rot on its own: a provider that kept
// `attempts = 0` in its own `onopen` while importing the module would leave the
// budget spec green and the storm in place. Both providers carry the same code,
// so both are driven here.
//
// Like the other UI specs in this folder this first executes in CI: this sandbox
// has no jest-environment-jsdom.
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

import { STABLE_OPEN_MS } from "@packages/utils/socket-retry";
import { WebSocketProvider } from "../../apps/user-ui/src/context/web-socket-context";
import { WebSocketProvider as SellerProvider } from "../../apps/seller-ui/src/context/web-socket-context";

const flush = async () => {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
};

beforeEach(() => {
  FakeWS.instances = [];
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
  jest.useFakeTimers();
});
afterEach(() => { cleanup(); jest.useRealTimers(); });

// One open-then-immediate-close, which is the flap the row is about: the server
// accepted the connection and dropped it at once.
const flap = async (instance: FakeWS) => {
  act(() => { instance.fireOpen(); instance.fireClose(); });
  await flush();
};

it("a buyer socket that opens and drops at once still backs off", async () => {
  render(React.createElement(WebSocketProvider, { user: { id: "u1" } }, React.createElement("div")));
  expect(FakeWS.instances).toHaveLength(1);

  await flap(FakeWS.instances[0]);
  act(() => { jest.advanceTimersByTime(1000); });
  expect(FakeWS.instances).toHaveLength(2);

  // The assertion that carries the row: the second flap waits two seconds, not
  // one. With `attempts = 0` back in onopen this socket is created at 1000ms and
  // the count below is 3 instead of 2.
  await flap(FakeWS.instances[1]);
  act(() => { jest.advanceTimersByTime(1000); });
  expect(FakeWS.instances).toHaveLength(2);
  act(() => { jest.advanceTimersByTime(1000); });
  expect(FakeWS.instances).toHaveLength(3);
});

it("a seller socket that opens and drops at once still backs off", async () => {
  render(React.createElement(SellerProvider, { seller: { id: "s1" } }, React.createElement("div")));
  expect(FakeWS.instances).toHaveLength(1);

  await flap(FakeWS.instances[0]);
  act(() => { jest.advanceTimersByTime(1000); });
  expect(FakeWS.instances).toHaveLength(2);

  await flap(FakeWS.instances[1]);
  act(() => { jest.advanceTimersByTime(1000); });
  expect(FakeWS.instances).toHaveLength(2);
  act(() => { jest.advanceTimersByTime(1000); });
  expect(FakeWS.instances).toHaveLength(3);
});

// The guarantee the budget exists for is only real if the provider tells it when
// a connection opened: with `budget.noteOpen` deleted, every case above still
// passes, because a flap looks the same as never connecting. A connection that
// stays up is the case that names the line.
it("a buyer socket that stays up resets the wait to one second", async () => {
  render(React.createElement(WebSocketProvider, { user: { id: "u3" } }, React.createElement("div")));

  // Spend the budget first, so a reset is visible against a grown wait.
  await flap(FakeWS.instances[0]);
  act(() => { jest.advanceTimersByTime(1000); });
  await flap(FakeWS.instances[1]);
  act(() => { jest.advanceTimersByTime(2000); });
  expect(FakeWS.instances).toHaveLength(3);

  // A connection that opens and stays past the stable window.
  act(() => { FakeWS.instances[2].fireOpen(); });
  act(() => { jest.advanceTimersByTime(STABLE_OPEN_MS + 1000); });
  act(() => { FakeWS.instances[2].fireClose(); });
  await flush();

  act(() => { jest.advanceTimersByTime(999); });
  expect(FakeWS.instances).toHaveLength(3);
  act(() => { jest.advanceTimersByTime(1); });
  expect(FakeWS.instances).toHaveLength(4);
});

it("a seller socket that stays up resets the wait to one second", async () => {
  render(React.createElement(SellerProvider, { seller: { id: "s3" } }, React.createElement("div")));

  await flap(FakeWS.instances[0]);
  act(() => { jest.advanceTimersByTime(1000); });
  await flap(FakeWS.instances[1]);
  act(() => { jest.advanceTimersByTime(2000); });
  expect(FakeWS.instances).toHaveLength(3);

  act(() => { FakeWS.instances[2].fireOpen(); });
  act(() => { jest.advanceTimersByTime(STABLE_OPEN_MS + 1000); });
  act(() => { FakeWS.instances[2].fireClose(); });
  await flush();

  act(() => { jest.advanceTimersByTime(999); });
  expect(FakeWS.instances).toHaveLength(3);
  act(() => { jest.advanceTimersByTime(1); });
  expect(FakeWS.instances).toHaveLength(4);
});

it("a close whose refresh outlives the provider does not reconnect", async () => {
  let finishRefresh: any = () => {};
  fetchMock.mockImplementation(() => new Promise((resolve) => { finishRefresh = resolve; }));

  const view = render(
    React.createElement(WebSocketProvider, { user: { id: "u2" } }, React.createElement("div")),
  );
  expect(FakeWS.instances).toHaveLength(1);

  // The close starts its refresh and the provider unmounts while it is in
  // flight. The cleanup clears a timer that does not exist yet, so the timer
  // created after the refresh is the one that has to be refused.
  FakeWS.instances[0].fireClose();
  view.unmount();
  await act(async () => {
    finishRefresh({ ok: true, status: 200 });
    await Promise.resolve();
    await Promise.resolve();
  });
  act(() => { jest.advanceTimersByTime(60000); });

  expect(FakeWS.instances).toHaveLength(1);
});
