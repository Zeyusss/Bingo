/** @jest-environment jsdom */
// A build can ship without the chat endpoint. `new WebSocket(undefined)` throws, and the
// reconnect budget cannot tell that from a down server, so the app spent the budget against a
// socket that was never going to open: the inbox said "Chat is reconnecting" forever and told
// the sender their message was not sent when nothing had tried to send it.
//
// What this file pins: no socket is built without an endpoint, the context says so, and the
// two sentences stay apart - "not available on this build" for a build with no chat, and
// "reconnecting" for a build that has one and cannot reach it.
import React from "react";
import { render, screen, cleanup } from "@testing-library/react";

class FakeWS {
  static instances: FakeWS[] = [];
  url: string;
  onopen: any; onclose: any; onerror: any; onmessage: any;
  readyState = 0;
  constructor(url: string) { this.url = url; FakeWS.instances.push(this); }
  close() {}
  send() {}
}
(global as any).WebSocket = FakeWS;
(global as any).fetch = jest.fn(() => Promise.reject(new Error("offline")));

import { chatEndpointOf } from "@packages/utils/socket-retry";
import { WebSocketProvider } from "../../apps/user-ui/src/context/web-socket-context";
import { WebSocketProvider as SellerProvider } from "../../apps/seller-ui/src/context/web-socket-context";
import { useWebSocket } from "../../apps/user-ui/src/context/web-socket-context";
import { useWebSocket as useSellerWebSocket } from "../../apps/seller-ui/src/context/web-socket-context";

const probeOf = (context: any) => React.createElement("span", { "data-testid": "probe" }, JSON.stringify({
  chatAvailable: context?.chatAvailable,
  wsReady: context?.wsReady,
}));

const Probe = () => probeOf(useWebSocket());

// The seller app has its own context, so it needs its own reader: a probe built on the buyer's
// hook reads null inside the seller provider and would pass while proving nothing.
const SellerProbe = () => probeOf(useSellerWebSocket());

beforeEach(() => { FakeWS.instances = []; });
afterEach(() => { cleanup(); delete process.env.NEXT_PUBLIC_CHATTING_wEBSOCKET_URI; });

describe("the chat endpoint a build was given", () => {
  it("is null for a missing, blank, relative or non-websocket value", () => {
    expect(chatEndpointOf(undefined)).toBeNull();
    expect(chatEndpointOf(null)).toBeNull();
    expect(chatEndpointOf("")).toBeNull();
    expect(chatEndpointOf("   ")).toBeNull();
    expect(chatEndpointOf("/chatting")).toBeNull();
    expect(chatEndpointOf("https://chat.example.test")).toBeNull();
    expect(chatEndpointOf("not a url")).toBeNull();
  });

  it("is the endpoint itself when the value is a websocket URL", () => {
    expect(chatEndpointOf("ws://chat.test")).toBe("ws://chat.test");
    expect(chatEndpointOf("wss://chat.example.test/")).toBe("wss://chat.example.test");
    expect(chatEndpointOf("  wss://chat.example.test/socket  ")).toBe("wss://chat.example.test/socket");
  });
});

describe("a build with no chat endpoint", () => {
  it("builds no socket at all, for either app, and says chat is not available", () => {
    delete process.env.NEXT_PUBLIC_CHATTING_wEBSOCKET_URI;
    render(React.createElement(WebSocketProvider, { user: { id: "u1" }, children: React.createElement(Probe) }));
    render(React.createElement(SellerProvider, { seller: { id: "s1" }, children: React.createElement(SellerProbe) }));

    expect(FakeWS.instances).toHaveLength(0);
    for (const probe of screen.getAllByTestId("probe")) {
      expect(JSON.parse(probe.textContent || "{}")).toEqual({ chatAvailable: false, wsReady: false });
    }
  });

  it("still renders the app around it", () => {
    delete process.env.NEXT_PUBLIC_CHATTING_wEBSOCKET_URI;
    render(
      React.createElement(WebSocketProvider, {
        user: { id: "u1" },
        children: React.createElement("p", null, "the rest of the shop"),
      }),
    );
    expect(screen.getByText("the rest of the shop")).toBeTruthy();
  });
});

describe("a build with an endpoint", () => {
  it("connects to it and reports chat as available", () => {
    process.env.NEXT_PUBLIC_CHATTING_wEBSOCKET_URI = "wss://chat.example.test";
    render(React.createElement(WebSocketProvider, { user: { id: "u1" }, children: React.createElement(Probe) }));

    expect(FakeWS.instances).toHaveLength(1);
    expect(FakeWS.instances[0].url).toBe("wss://chat.example.test");
    expect(JSON.parse(screen.getByTestId("probe").textContent || "{}")).toEqual({
      chatAvailable: true,
      wsReady: false,
    });
  });
});
