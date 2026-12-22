/* The live WebSocket at /api/v1/live. It runs on the same HTTP server as Express, but upgrades
are handled here, so the checks are repeated in the AGENTS.md order:

  1. CORS        — the Origin header must be on the allowlist (a missing Origin is a native app).
  2. Rate limit  — upgrade attempts per IP per minute; then open sockets per user.
  3. Login token — the first message is {type:"auth", token}, within a few seconds.
  4. Role        — any signed-in role may connect; the role decides which events it receives.
  5. Validation  — every message is parsed with zod and size-capped.

The socket closes when the token expires; the app reconnects with a refreshed token.
Nothing here logs tokens, user IDs, names or phone numbers. */
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { tokenIsCurrent, type CurrentAccess } from "../../middleware/authenticate";
import { ANY_SIGNED_IN } from "../../middleware/protect";
import { clientIpKey } from "../../utils/client-ip";
import { verifyAccessToken } from "../../utils/jwt";
import type { LiveHub } from "./live.hub";
import { authMessage, MAX_MESSAGE_BYTES } from "./live.validation";

export const LIVE_PATH = "/api/v1/live";

/* Close codes the app understands. 4401 means "refresh your token, then reconnect". */
export const CLOSE = {
  invalidMessage: 4400,
  invalidToken: 4401,
  tooManySockets: 4429,
  shuttingDown: 1001,
} as const;

export type LiveServerOptions = {
  hub: LiveHub;
  jwtSecret: Uint8Array;
  /* Used to check the token and to work out when it expires. */
  clock: () => Date;
  allowedOrigins?: readonly string[];
  authTimeoutMs?: number;
  heartbeatMs?: number;
  upgradeLimit?: { windowMs: number; limit: number };
  /* Plan 81: the same stored-role check and proxy setting as the API. */
  currentAccess?: CurrentAccess;
  trustProxyHops?: number;
};

export type LiveServer = { close: () => Promise<void> };

type Alive = WebSocket & { isAlive?: boolean };

function reject(socket: Duplex, status: number, reason: string): void {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/* undefined for a path that can't be parsed ("//" for example): new URL() throws on it (plan 81). */
function pathOf(url: string | undefined): string | undefined {
  try {
    return new URL(url ?? "/", "http://localhost").pathname;
  } catch {
    return undefined;
  }
}

export function attachLiveServer(server: Server, options: LiveServerOptions): LiveServer {
  const { hub, jwtSecret, clock } = options;
  // Plan 75: CORS_ALLOWED_ORIGINS, passed in by index.ts. Without a list, every browser Origin is refused.
  const origins = options.allowedOrigins ?? [];
  const authTimeoutMs = options.authTimeoutMs ?? 5_000;
  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const limit = options.upgradeLimit ?? { windowMs: 60_000, limit: 10 };

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  const attempts = new Map<string, { count: number; resetAt: number }>();

  /* 2a. Upgrade attempts per IP, in a fixed window. */
  function allowAttempt(ip: string): boolean {
    const now = Date.now();
    const entry = attempts.get(ip);
    if (!entry || entry.resetAt <= now) {
      attempts.set(ip, { count: 1, resetAt: now + limit.windowMs });
      return true;
    }
    entry.count++;
    return entry.count <= limit.limit;
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of attempts) if (entry.resetAt <= now) attempts.delete(ip);
  }, limit.windowMs);
  sweep.unref();

  function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Plan 81: Node hands over the raw socket with no error listener. Without one, a client that resets
    // the connection while it is being refused raises an unhandled error and ends the process.
    socket.on("error", () => socket.destroy());

    const path = pathOf(req.url);
    if (path === undefined) return reject(socket, 400, "Bad Request");
    if (path !== LIVE_PATH) return reject(socket, 404, "Not Found");

    // 1. CORS: browsers always send Origin; native apps send none.
    const origin = req.headers.origin;
    if (origin !== undefined && !origins.includes(origin)) return reject(socket, 403, "Forbidden");

    // 2. Rate limit on upgrade attempts.
    if (!allowAttempt(clientIpKey(req, options.trustProxyHops ?? 0))) return reject(socket, 429, "Too Many Requests");

    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws as Alive));
  }

  function onConnection(ws: Alive): void {
    let state: "waiting" | "checking" | "ready" = "waiting";
    let expiry: NodeJS.Timeout | undefined;
    ws.isAlive = true;

    const authTimer = setTimeout(() => ws.close(CLOSE.invalidToken, "Sign in again"), authTimeoutMs);

    const cleanup = () => {
      clearTimeout(authTimer);
      if (expiry) clearTimeout(expiry);
      hub.remove(ws);
    };

    ws.on("pong", () => {
      ws.isAlive = true;
    });
    ws.on("close", cleanup);
    ws.on("error", () => ws.terminate());

    ws.on("message", (data: RawData, isBinary: boolean) => {
      // The only message the app sends is the first one. Anything after it is invalid.
      if (state !== "waiting") return ws.close(CLOSE.invalidMessage, "Unexpected message");
      state = "checking";

      // 5. Validation of the message shape.
      let parsed;
      try {
        parsed = isBinary ? undefined : authMessage.safeParse(JSON.parse(data.toString()));
      } catch {
        parsed = undefined;
      }
      if (!parsed?.success) return ws.close(CLOSE.invalidMessage, "Invalid message");

      // 3. Login token.
      void verifyAccessToken(parsed.data.token, jwtSecret, clock())
        .then(async (claims) => {
          // Plan 81: an account that has changed since the token was made, or that can't be read, is refused below.
          if (!(await tokenIsCurrent(claims, options.currentAccess))) throw new Error("stale token");
          return claims;
        })
        .then(
        (claims) => {
          if (ws.readyState !== ws.OPEN) return;
          clearTimeout(authTimer);

          // 4. Role.
          if (!ANY_SIGNED_IN.includes(claims.role)) return ws.close(CLOSE.invalidToken, "Sign in again");

          // 2b. Open sockets per user.
          if (!hub.add(ws, { userId: claims.userId, role: claims.role })) {
            return ws.close(CLOSE.tooManySockets, "Too many connections");
          }

          const msLeft = claims.exp * 1000 - clock().getTime();
          if (msLeft <= 0) return ws.close(CLOSE.invalidToken, "Sign in again");
          expiry = setTimeout(() => ws.close(CLOSE.invalidToken, "Sign in again"), msLeft);

          state = "ready";
          ws.send(JSON.stringify({ type: "ready" }));
        },
        () => ws.close(CLOSE.invalidToken, "Sign in again"),
      );
    });
  }

  /* Drop sockets that stop answering pings (phone went offline, network changed). */
  const heartbeat = setInterval(() => {
    for (const client of wss.clients as Set<Alive>) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();

  server.on("upgrade", onUpgrade);

  let closing: Promise<void> | undefined;
  return {
    close: () =>
      (closing ??= new Promise<void>((resolve) => {
        server.off("upgrade", onUpgrade);
        clearInterval(heartbeat);
        clearInterval(sweep);
        for (const client of wss.clients) client.close(CLOSE.shuttingDown, "Server shutting down");
        // Give clients a moment to answer the close, then cut whatever is left.
        setTimeout(() => {
          for (const client of wss.clients) client.terminate();
        }, 1_000).unref();
        wss.close(() => resolve());
      })),
  };
}
