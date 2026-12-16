import http from "http";
import type { AddressInfo } from "net";
import { WebSocket, WebSocketServer } from "ws";
import {
  CHAT_SOCKET_PATH,
  LOG_SOCKET_PATH,
  installWebSocketUpgrades,
} from "../../apps/api-gateway/src/websocket-upgrade";

// The gateway used to proxy /chatting as plain HTTP only, so a WebSocket could
// not upgrade through it: the browser's handshake reached an express-http-proxy
// mount that had already decided this was an ordinary request. DEPLOY.md
// publishes the gateway and nothing else, so chat worked in the tests - which
// pointed at the chatting service's own port - and could not work in the
// deployment the tests were supposed to stand for. The admin console's log
// stream was the same gap on a second port, and the second route here is that
// one.
//
// These cases drive real sockets rather than a fake one: upstreams that are
// actual `ws` servers on real ports, the gateway's own HTTP server, and a real
// client handshake through it. A unit test that stubbed the tunnel would pass
// with the upgrade still broken, which is the defect being fixed.
//
// The property these cases exist to keep is that the gateway is closed by
// default: a route is a path and a target named in the table, and an upgrade on
// anything else is closed without an answer. Widening this into a general
// upgrade proxy would take that away, so the last case fails if it happens.

const listen = (server: http.Server): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });

const close = (server: http.Server): Promise<void> =>
  new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });

type Seen = { url?: string; cookie?: string; origin?: string };

const startService = async () => {
  const seen: Seen[] = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket, request) => {
    seen.push({
      url: request.url,
      cookie: request.headers.cookie,
      origin: request.headers.origin as string | undefined,
    });
    socket.on("message", (data) => socket.send(`echo:${data.toString()}`));
  });
  const port = await listen(server);
  return { server, wss, port, seen };
};

type Service = Awaited<ReturnType<typeof startService>>;

const startGateway = async (chat: Service, log: Service) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("proxied");
  });
  const closeTunnels = installWebSocketUpgrades(server, [
    { name: "chat", path: CHAT_SOCKET_PATH, target: `http://127.0.0.1:${chat.port}` },
    { name: "admin log", path: LOG_SOCKET_PATH, target: `http://127.0.0.1:${log.port}` },
  ]);
  const port = await listen(server);
  return { server, port, closeTunnels };
};

const open = (url: string, headers: Record<string, string> = {}) =>
  new Promise<{ socket?: WebSocket; error?: string; status?: number }>((resolve) => {
    const socket = new WebSocket(url, { headers });
    let settled = false;
    // Cleared on the way out: a timer left behind holds the suite open for its
    // whole 8s after the last case has answered.
    const timer = setTimeout(() => done({ error: "no answer in 8s" }), 8000);
    function done(value: { socket?: WebSocket; error?: string; status?: number }) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }
    socket.on("open", () => done({ socket }));
    socket.on("unexpected-response", (_request, response) => {
      done({ status: response.statusCode });
      socket.terminate();
    });
    socket.on("error", (error: Error) => done({ error: error.message }));
  });

const say = (socket: WebSocket, message: string) =>
  new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no frame came back")), 8000);
    socket.on("message", (data) => {
      clearTimeout(timer);
      resolve(data.toString());
    });
    socket.send(message);
  });

describe("the sockets the gateway upgrades", () => {
  let chat: Service;
  let log: Service;
  let gateway: Awaited<ReturnType<typeof startGateway>>;

  beforeEach(async () => {
    chat = await startService();
    log = await startService();
    gateway = await startGateway(chat, log);
  });

  afterEach(async () => {
    gateway.closeTunnels();
    await close(gateway.server);
    for (const service of [chat, log]) {
      for (const client of service.wss.clients) client.terminate();
      service.wss.close();
      await close(service.server);
    }
  });

  it("upgrades the chat path and carries frames both ways", async () => {
    const { socket, error, status } = await open(`ws://127.0.0.1:${gateway.port}${CHAT_SOCKET_PATH}`, {
      cookie: "access_token=abc",
      origin: "http://localhost:3000",
    });
    expect(error ?? (status ? `status ${status}` : undefined)).toBeUndefined();
    expect(socket).toBeDefined();
    await expect(say(socket as WebSocket, "hello")).resolves.toBe("echo:hello");
    (socket as WebSocket).close();

    // The request reached the service as the client wrote it: same path, same
    // cookie, same Origin. The chat service authenticates the socket from that
    // cookie and refuses an Origin it does not know, so a tunnel that rewrote a
    // header would be deciding for the client.
    expect(chat.seen).toEqual([
      { url: CHAT_SOCKET_PATH, cookie: "access_token=abc", origin: "http://localhost:3000" },
    ]);
    expect(log.seen).toHaveLength(0);
  });

  it("upgrades the log path to logger-service, not to the chat service", async () => {
    const { socket, error } = await open(`ws://127.0.0.1:${gateway.port}${LOG_SOCKET_PATH}`, {
      cookie: "access_token=admin",
      origin: "http://localhost:3002",
    });
    expect(error).toBeUndefined();
    expect(socket).toBeDefined();
    await expect(say(socket as WebSocket, "ping")).resolves.toBe("echo:ping");
    (socket as WebSocket).close();

    expect(log.seen).toEqual([
      { url: LOG_SOCKET_PATH, cookie: "access_token=admin", origin: "http://localhost:3002" },
    ]);
    // The two routes are separate doors: a log socket must never reach the chat
    // service, which is the mistake a single shared prefix would make.
    expect(chat.seen).toHaveLength(0);
  });

  it("leaves ordinary HTTP on a socket's path to the proxy", async () => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${CHAT_SOCKET_PATH}/api/health`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("proxied");
    expect(chat.seen).toHaveLength(0);
  });

  it("closes an upgrade on any path the table does not name", async () => {
    for (const path of ["/api", "/", `${LOG_SOCKET_PATH}extra`]) {
      const { socket, error } = await open(`ws://127.0.0.1:${gateway.port}${path}`);
      expect(socket).toBeUndefined();
      expect(error).toBeDefined();
    }
    expect(chat.seen).toHaveLength(0);
    expect(log.seen).toHaveLength(0);
  });

  it("answers 502 when the service behind a route is not listening", async () => {
    // A port nothing is on: bound once to learn a free one, then released.
    const probe = http.createServer();
    const deadPort = await listen(probe);
    await close(probe);
    const spare = await startGateway(chat, { ...log, port: deadPort });
    try {
      const { socket, status } = await open(`ws://127.0.0.1:${spare.port}${LOG_SOCKET_PATH}`);
      expect(socket).toBeUndefined();
      expect(status).toBe(502);
    } finally {
      spare.closeTunnels();
      await close(spare.server);
    }
  });

  it("closes the tunnels it opened when the gateway shuts down", async () => {
    const { socket } = await open(`ws://127.0.0.1:${gateway.port}${CHAT_SOCKET_PATH}`);
    expect(socket).toBeDefined();
    const closed = new Promise<number>((resolve) => (socket as WebSocket).on("close", (code) => resolve(code)));
    gateway.closeTunnels();
    await expect(closed).resolves.toBeGreaterThan(0);
  });
});
