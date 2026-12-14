/**
 * @jest-environment jsdom
 */
// A missing or wrong chat socket URL used to be built into `new WebSocket(undefined)`, which fails,
// closes, and takes the reconnect path - and that path refreshes a single-use token on every
// attempt. On the live stack that read as a refresh loop on every page visit, and the 400 branch of
// the handler clears the refresh cookies it was presented with, so a configuration error looked
// like a sign-out.
//
// The guard: no socket is built when there is no usable URL, nothing is refreshed, and the context
// says the socket is unavailable so a page can be honest instead of silent.
import { render, cleanup, act } from "@testing-library/react";

process.env.NEXT_PUBLIC_SERVER_URL = "http://api.test";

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
}
(global as any).WebSocket = FakeWS;

const fetchMock = jest.fn();
(global as any).fetch = fetchMock;

import { WebSocketProvider as BuyerProvider, useWebSocket } from "../../apps/user-ui/src/context/web-socket-context";
import { WebSocketProvider as SellerProvider, useWebSocket as useSellerSocket } from "../../apps/seller-ui/src/context/web-socket-context";

const Seen = () => {
  const { wsReady, socketUnavailable } = useWebSocket() ?? {};
  return <span data-testid="state">{`${wsReady}|${socketUnavailable}`}</span>;
};

const SellerSeen = () => {
  const { wsReady, socketUnavailable } = useSellerSocket() ?? {};
  return <span data-testid="state">{`${wsReady}|${socketUnavailable}`}</span>;
};

const mount = (Provider: any, url: string | undefined, child: any = <Seen />) => {
  if (url === undefined) delete process.env.NEXT_PUBLIC_CHATTING_wEBSOCKET_URI;
  else process.env.NEXT_PUBLIC_CHATTING_wEBSOCKET_URI = url;
  return render(
    <Provider seller={{ id: "seller-1" }} user={{ id: "buyer-1" }}>
      {child}
    </Provider>,
  );
};

beforeEach(() => {
  FakeWS.instances = [];
  fetchMock.mockReset();
});
afterEach(cleanup);

it("builds no socket and refreshes nothing when the URL is unset", async () => {
  const { getByTestId } = mount(BuyerProvider, undefined);
  await act(async () => {});
  expect(FakeWS.instances).toHaveLength(0);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(getByTestId("state").textContent).toBe("false|true");
});

it("refuses a URL that is not a socket URL, rather than handing it to WebSocket", async () => {
  const { getByTestId } = mount(BuyerProvider, "http://chat.test");
  await act(async () => {});
  expect(FakeWS.instances).toHaveLength(0);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(getByTestId("state").textContent).toBe("false|true");
});

it("connects when the URL is a socket URL, and still says the socket is available", async () => {
  const { getByTestId } = mount(BuyerProvider, "ws://chat.test");
  await act(async () => {});
  expect(FakeWS.instances).toHaveLength(1);
  expect(FakeWS.instances[0].url).toBe("ws://chat.test");
  expect(getByTestId("state").textContent).toBe("false|false");
});

it("holds the same guard on the seller side", async () => {
  const { getByTestId } = mount(SellerProvider, undefined, <SellerSeen />);
  await act(async () => {});
  expect(FakeWS.instances).toHaveLength(0);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(getByTestId("state").textContent).toBe("false|true");
});
