import http from "http";
import type { AddressInfo } from "net";
import { WebSocket, WebSocketServer } from "ws";
import { installChatSocketUpgrade } from "../../apps/api-gateway/src/chat-socket-upgrade";

// The gateway used to proxy /chatting as plain HTTP only, so a WebSocket could
// not upgrade through it: the browser's handshake reached an express-http-proxy
// mount that had already decided this was an ordinary request. DEPLOY.md
// publishes the gateway and nothing else, so chat worked in the tests - which
// pointed at the chatting service's own port - and could not work in the
// deployment the tests were supposed to stand for.
//
// These cases drive real sockets rather than a fake one: an upstream that is an
// actual `ws` server on a real port, the gateway's own HTTP server, and a real
// client handshake through it. A unit test that stubbed the tunnel would pass
// with the upgrade still broken, which is the defect being fixed.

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

const startChatService = async () => {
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

const startGateway = async (chattingUrl: string) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("proxied");
  });
  const closeTunnels = installChatSocketUpgrade(server, chattingUrl);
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

describe("the chat socket through the gateway", () => {
  let chat: Awaited<ReturnType<typeof startChatService>>;
  let gateway: Awaited<ReturnType<typeof startGateway>>;

  beforeEach(async () => {
    chat = await startChatService();
    gateway = await startGateway(`http://127.0.0.1:${chat.port}`);
  });

  afterEach(async () => {
    gateway.closeTunnels();
    await close(gateway.server);
    for (const client of chat.wss.clients) client.terminate();
    chat.wss.close();
    await close(chat.server);
  });

  it("upgrades on /chatting and carries frames both ways", async () => {
    const { socket, error, status } = await open(`ws://127.0.0.1:${gateway.port}/chatting`, {
      cookie: "access_token=abc",
      origin: "http://localhost:3000",
    });
    expect(error ?? (status ? `status ${status}` : undefined)).toBeUndefined();
    expect(socket).toBeDefined();

    const reply = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no frame came back")), 8000);
      socket!.on("message", (data) => {
        clearTimeout(timer);
        resolve(data.toString());
      });
      socket!.send("hello");
    });
    expect(reply).toBe("echo:hello");
    socket!.close();

    // The request reached the service as the client wrote it: same path, same
    // cookie, same Origin. The chat service authenticates the socket from that
    // cookie and refuses an Origin it does not know, so a tunnel that rewrote a
    // header would be deciding for the client.
    expect(chat.seen).toHaveLength(1);
    expect(chat.seen[0]).toEqual({
      url: "/chatting",
      cookie: "access_token=abc",
      origin: "http://localhost:3000",
    });
  });

  it("leaves ordinary HTTP on the same path to the proxy", async () => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}/chatting/api/health`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("proxied");
    expect(chat.seen).toHaveLength(0);
  });

  it("closes an upgrade on any other path instead of opening a second door", async () => {
    const { socket, error } = await open(`ws://127.0.0.1:${gateway.port}/api`);
    expect(socket).toBeUndefined();
    expect(error).toBeDefined();
    expect(chat.seen).toHaveLength(0);
  });

  it("answers 502 when the chat service is not listening", async () => {
    // A port nothing is on: bound once to learn a free one, then released.
    const probe = http.createServer();
    const deadPort = await listen(probe);
    await close(probe);
    const spare = await startGateway(`http://127.0.0.1:${deadPort}`);
    try {
      const { socket, status } = await open(`ws://127.0.0.1:${spare.port}/chatting`);
      expect(socket).toBeUndefined();
      expect(status).toBe(502);
    } finally {
      spare.closeTunnels();
      await close(spare.server);
    }
  });

  it("closes the tunnels it opened when the gateway shuts down", async () => {
    const { socket } = await open(`ws://127.0.0.1:${gateway.port}/chatting`);
    expect(socket).toBeDefined();
    const closed = new Promise<number>((resolve) => socket!.on("close", (code) => resolve(code)));
    gateway.closeTunnels();
    await expect(closed).resolves.toBeGreaterThan(0);
  });
});
