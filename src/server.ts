/* This file is used to start the server and handle the shutdown process. */

import { createServer, type Server } from "node:http";
import { createApp, type AppDeps } from "./app";
import { errorCode } from "./common/error-code";
import { attachLiveServer, type LiveServer } from "./modules/live/live.server";
import type { Env } from "./config/env";

/* This code help the close the resource safely during the shutdown time of server */

// run() -> it is function to execute the tasks
export type CleanupTask = { name: string; run: () => Promise<void> };

/* This define the time taken by sever to shutdown */
const SHUTDOWN_TIMEOUT_MS = 10_000;

/* it stores the reference of HTTP Sever */
let server: Server | undefined;
/* The live WebSocket, closed first on shutdown so open sockets don't hold the server open. */
let liveServer: LiveServer | undefined;
/* This store the promise of shutdown sever process */
let shutdownPromise: Promise<void> | undefined;

/* This stores the list of resources that need to be close during server shutdown.. */
let cleanupTasks: readonly CleanupTask[] = [];
/* Plan 79: work that must finish answering its callers before the HTTP server can close (the
speech-to-text queue). Started first at shutdown and awaited together with the HTTP close. */
let drainTasks: readonly CleanupTask[] = [];

// It starts the server
export function startServer(env: Env, cleanup: readonly CleanupTask[] = [], deps: AppDeps = {}, drain: readonly CleanupTask[] = []): Server {
  const port = env.PORT;
  cleanupTasks = cleanup;
  drainTasks = drain;

  /* CreateServer() -> It creates the HTTP Server around App, createApp() -> it provide all the req dependencies need to create an Express App */
  server = createServer(createApp(deps));

  /* The live WebSocket shares this server. It needs the auth settings to verify tokens. */
  if (deps.live) {
    if (!deps.auth) throw new Error("Live updates need auth settings to verify tokens");
    // Plans 81 and 82: without it, a disabled account or an old role would keep working until the token expires.
    if (!deps.auth.currentAccess) throw new Error("Signed-in access needs currentAccess to check the stored account");
    liveServer = attachLiveServer(server, {
      hub: deps.live.hub,
      jwtSecret: deps.auth.settings.jwtSecret,
      clock: deps.auth.clock,
      // Plan 64: the same list CORS uses in app.ts.
      allowedOrigins: deps.allowedOrigins,
      currentAccess: deps.auth.currentAccess,
      trustProxyHops: deps.trustProxyHops,
    });
  }

  // Server Error
  server.on("error", (error: NodeJS.ErrnoException) => {
    console.error(`Server error: ${error.code ?? error.name}`);
    process.exit(1);
  });

  // server has started listing on Given Port
  server.listen(port, () => {
    console.log(`API listening on port ${port}`);
  });

 
  // IT Terminate the process from Task Manager -> SIGNAL TERMINATION
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
 // This is SIGNAL INTTRUPTION -> ctrl+C 
  process.on("SIGINT", () => void shutdown("SIGINT"));

  return server;
}


// Server Shutdown
function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shutdownPromise) return shutdownPromise;

  console.log(`${signal} received, shutting down`);


  // this code help to froce shutdown the server and if the server is not shutdown in 10 sec
  const forceExit = setTimeout(() => {
    console.error("Shutdown timed out, forcing exit");
    server?.closeAllConnections();
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  shutdownPromise = (async () => {
    let exitCode = 0; // Successful Shutdown

    /* Plan 79: drains start first, because server.close() waits for in-flight requests and a drain
    is what answers them (for example a transcription still in the queue). */
    const drains = Promise.all(
      drainTasks.map((task) =>
        task.run().catch((error: unknown) => {
          exitCode = 1;
          console.error(`Drain "${task.name}" failed: ${errorCode(error)}`);
        }),
      ),
    );

    try {
      await liveServer?.close();
    } catch (error) {
      exitCode = 1;
      console.error(`Live server close failed: ${errorCode(error)}`);
    }

    try {
      await closeHttpServer();
    } catch (error) {
      exitCode = 1; //
      console.error(`HTTP server close failed: ${errorCode(error)}`);
    }
    await drains;

    for (const task of cleanupTasks) {
      try {
        await task.run();
      } catch (error) {
        exitCode = 1;
        console.error(`Cleanup "${task.name}" failed: ${errorCode(error)}`);
      }
    }

    console.log("Shutdown complete");
    process.exit(exitCode);
  })();

  return shutdownPromise;
}

function closeHttpServer(): Promise<void> {
  return server ? closeServerGracefully(server) : Promise.resolve();
}

/* Stops accepting connections and resolves once every connection has closed.
Plan 79: a keep-alive connection whose request was still running when close() started (for example a
transcription answered by the drain) only becomes idle later. Idle connections are closed again every
100 ms until the server has closed, so shutdown never waits for a client's keep-alive timeout. The
interval is cleared in close()'s callback, which Node calls on success and on error; it is never
created for a server that isn't listening, and it is unref()'d so it can't hold the process open.
Exported for tests. */
export function closeServerGracefully(target: Server, sweepMs = 100): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!target.listening) return resolve();
    const idleSweep = setInterval(() => target.closeIdleConnections(), sweepMs);
    idleSweep.unref();
    target.close((error) => {
      clearInterval(idleSweep);
      if (error) reject(error);
      else resolve();
    });
    target.closeIdleConnections();
  });
}
