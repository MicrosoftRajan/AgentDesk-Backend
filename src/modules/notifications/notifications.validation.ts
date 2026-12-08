import { z } from "zod";
import { idParams, pagination } from "../../common/schemas";

export { idParams };

/* Own notifications, newest first. `unread=true` lists only unread ones. */
export const listNotificationsQuery = z.strictObject({
  ...pagination,
  unread: z.enum(["true", "false"]).optional(),
});
export type ListNotificationsQuery = z.infer<typeof listNotificationsQuery>;

export const emptyBody = z.strictObject({});
