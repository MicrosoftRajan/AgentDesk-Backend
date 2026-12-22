/* Plan 81 (F1, F2): a live server in its own process, so a test can see whether bad network input ends
it. Loopback only, no database, a test-only secret. Prints its port once it listens. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createLiveHub } from "../../src/modules/live/live.hub";
import { attachLiveServer } from "../../src/modules/live/live.server";

const server = createServer((_req, res) => res.writeHead(404).end());
attachLiveServer(server, {
  hub: createLiveHub(),
  jwtSecret: new TextEncoder().encode("test-secret-that-is-long-enough-0123456789"),
  clock: () => new Date(),
  upgradeLimit: { windowMs: 60_000, limit: 1_000 },
});
server.listen(0, "127.0.0.1", () => console.log(`port ${(server.address() as AddressInfo).port}`));
