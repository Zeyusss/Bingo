/**
 * @jest-environment jsdom
 */
// Row 510: the admin log stream's socket effect.
//
// Three defects in one effect, and the reason the row took weeks to find: the
// error handler logged the event object, which serialises to {} because an
// ErrorEvent keeps its fields on the prototype, so the console line said nothing
// about the refused socket. The other two are quieter: the close handler's
// three-second reconnect timer was never cleared, so a close during unmount
// built a socket on a component that was gone, and isPaused sat in the effect's
// dependencies, so Pause tore the stream down and opened a second one just to
// stop reading it.
//
// The socket is stubbed, so this is about the effect's own lifecycle, not about
// what a server does.
import React from "react";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";

jest.mock("lucide-react", () => {
  const Icon = () => null;
  return new Proxy({}, { get: () => Icon });
});
jest.mock("packages/ui", () => ({
  Button: ({ children, ...rest }: any) => <button {...rest}>{children}</button>,
}));
jest.mock("../../apps/admin-ui/src/app/shared/components/HelpModal", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("../../apps/admin-ui/src/app/shared/components/HelpButton", () => ({
  __esModule: true,
  default: () => null,
}));

import LogViewer from "../../apps/admin-ui/src/app/dashboard/loggers/page";

class FakeSocket {
  static instances: FakeSocket[] = [];
  url: string;
  readyState = 0; // CONNECTING
  onopen: ((e?: any) => void) | null = null;
  onmessage: ((e: any) => void) | null = null;
  onclose: ((e?: any) => void) | null = null;
  onerror: ((e?: any) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  // A browser answers close() with a close event, which is what makes the old
  // reconnect timer reachable: unmount closes the socket, the close schedules a
  // reconnect, and nothing is left to clear it.
  close() {
    this.readyState = 3; // CLOSED
    this.onclose?.({ code: 1000 });
  }

  // A refused connect, in the order a browser produces it: readyState is already
  // CLOSED by the time error fires, and the close follows. An earlier version of
  // this spec fired close first, an order a refused connect never produces.
  refuse(code = 1006) {
    this.readyState = 3;
    this.onerror?.({ type: "error" });
    this.onclose?.({ code });
  }
}

let errorSpy: jest.SpyInstance;

beforeEach(() => {
  FakeSocket.instances = [];
  (global as any).WebSocket = FakeSocket;
  process.env.NEXT_PUBLIC_SOCKET_URI = "ws://localhost:4000";
  jest.useFakeTimers();
  errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it("does not open a second socket when the stream closes during unmount", () => {
  const { unmount } = render(<LogViewer />);
  expect(FakeSocket.instances).toHaveLength(1);

  unmount();
  act(() => {
    jest.advanceTimersByTime(10_000);
  });

  expect(FakeSocket.instances).toHaveLength(1);
});

it("says which socket to which address failed, instead of printing the event object", () => {
  render(<LogViewer />);
  const socket = FakeSocket.instances[0];

  act(() => {
    socket.refuse(1006);
  });

  expect(errorSpy).toHaveBeenCalledTimes(1);
  const line = String(errorSpy.mock.calls[0][0]);
  expect(line).toContain("[LogViewer] WebSocket error");
  // The address is the fact the old line never carried, and the only field that
  // varies in production: an ErrorEvent's own fields are constant.
  expect(line).toContain("url=ws://localhost:4000");
  expect(line).toContain("readyState=3");
});

it("says why the stream closed, on the close, where the code exists", () => {
  const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  render(<LogViewer />);
  const socket = FakeSocket.instances[0];

  act(() => {
    socket.refuse(1006);
  });

  const closeLine = String(warnSpy.mock.calls.at(-1)?.[0]);
  expect(closeLine).toContain("[LogViewer] WebSocket closed");
  expect(closeLine).toContain("code=1006");
  // A close is not an error by itself: the browser check records console errors
  // as issues, so the close line must not be one.
  expect(errorSpy).toHaveBeenCalledTimes(1);
  expect(String(errorSpy.mock.calls[0][0])).not.toContain("code=");
});

it("does not reconnect the stream just because logging was paused", () => {
  render(<LogViewer />);
  const socket = FakeSocket.instances[0];

  fireEvent.click(screen.getByText("Pause"));

  expect(FakeSocket.instances).toHaveLength(1);
  expect(socket.readyState).toBe(0);
});

it("stops reading the stream while paused, and reads it again after", () => {
  render(<LogViewer />);
  const socket = FakeSocket.instances[0];

  fireEvent.click(screen.getByText("Pause"));
  act(() => {
    socket.onmessage?.({
      data: JSON.stringify({ type: "info", message: "while paused", timestamp: new Date().toISOString(), source: "api" }),
    });
    jest.advanceTimersByTime(2_000);
  });
  expect(screen.queryByText("while paused")).toBeNull();

  fireEvent.click(screen.getByText("Resume"));
  act(() => {
    socket.onmessage?.({
      data: JSON.stringify({ type: "info", message: "after resume", timestamp: new Date().toISOString(), source: "api" }),
    });
    jest.advanceTimersByTime(2_000);
  });
  expect(screen.getByText("after resume")).toBeTruthy();
});

// Row 2434: a build with no socket address at all.
//
// The page used to build its socket from `process.env.NEXT_PUBLIC_SOCKET_URI!`,
// so with the name unset the constructor received the string "undefined", the
// catch logged "Failed to connect", and another attempt was scheduled in five
// seconds for as long as the page was open: a configuration error wearing the
// costume of an outage. The two states below are kept apart on purpose - nothing
// to connect to is not a connection that failed - and the first case is what a
// string scan cannot show, because a scan cannot see a guard that has lost its
// early return.
it("opens no socket and schedules no retry when there is no address to connect to", () => {
  delete process.env.NEXT_PUBLIC_SOCKET_URI;

  render(<LogViewer />);
  expect(FakeSocket.instances).toHaveLength(0);

  act(() => {
    jest.advanceTimersByTime(30_000);
  });
  expect(FakeSocket.instances).toHaveLength(0);
  const pill = screen.getByText("Not configured");
  expect(pill).toBeTruthy();
  // A build with no address is not a fault, and an operator scanning the header
  // reads colour before words: the pill must not wear the disconnected pill's red.
  expect(pill.className).toContain("amber");
  expect(pill.className).not.toContain("red");
  // Nothing has been captured in this state, so the page must not promise to wait.
  expect(screen.getByText(/no lines can arrive/i)).toBeTruthy();
});

it("still reconnects when an address exists and the stream closes", () => {
  render(<LogViewer />);
  expect(FakeSocket.instances).toHaveLength(1);

  act(() => {
    FakeSocket.instances[0].refuse(1006);
  });
  act(() => {
    jest.advanceTimersByTime(3_000);
  });

  // The other half of the pair: a dropped socket comes back, so "no socket" and
  // "socket that closed" cannot be the same state on the page.
  expect(FakeSocket.instances).toHaveLength(2);
  expect(screen.queryByText("Not configured")).toBeNull();
});
