import { z } from "zod";

/* The only message the app sends: its access token, once, right after connecting. Browsers
cannot set an Authorization header on a WebSocket, so the token travels as the first message. */
export const authMessage = z
  .object({
    type: z.literal("auth"),
    token: z.string().min(1).max(4096),
  })
  .strict();

export type AuthMessage = z.infer<typeof authMessage>;

/* Largest message the server accepts, in bytes. */
export const MAX_MESSAGE_BYTES = 4 * 1024;
