/* Plan 81: the client address for the live WebSocket, which Express doesn't handle. The same rule as
Express's numeric "trust proxy": the socket address and then X-Forwarded-For are read from the nearest
hop outwards, and only `hops` of them are trusted. With 0 the header is ignored, so a client can't choose
its own address. IPv6 is grouped by network, as express-rate-limit does. */
import type { IncomingMessage } from "node:http";
import { ipKeyGenerator } from "express-rate-limit";

export function clientIpKey(req: IncomingMessage, hops: number): string {
  const forwarded = hops > 0 ? String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean) : [];
  const chain = [req.socket.remoteAddress ?? "unknown", ...forwarded.reverse()];
  return ipKeyGenerator(chain[Math.min(hops, chain.length - 1)]!);
}
