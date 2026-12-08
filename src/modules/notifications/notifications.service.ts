import { errorCode } from "../../common/error-code";
import { AppError } from "../../common/http";
import { pageInfo } from "../../common/schemas";
import type { LiveHub } from "../live/live.hub";
import type { NotificationsRepository } from "./notifications.repository";
import type { Caller } from "./notifications.types";
import type { ListNotificationsQuery } from "./notifications.validation";

export type NotificationsServiceDeps = { repo: NotificationsRepository; live?: { hub: LiveHub } };

/* Plan 39b. The user is always the token's user: nobody can read or mark another person's
notifications, and someone else's ID is "not found". */
export function createNotificationsService(deps: NotificationsServiceDeps) {
  const { repo } = deps;

  /* Tells the user's other open screens (e.g. the bell on another device). Never fails the request. */
  function announce(userId: string) {
    try {
      deps.live?.hub.publish({ type: "notifications.changed", userId });
    } catch (error) {
      console.error(`Live publish notifications.changed failed: ${errorCode(error)}`);
    }
  }

  return {
    async list(caller: Caller, query: ListNotificationsQuery) {
      const { rows, total, unread } = await repo.list(caller.userId, {
        unreadOnly: query.unread === "true",
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      return { notifications: rows, unreadCount: unread, pagination: pageInfo(query, total) };
    },

    async markRead(caller: Caller, id: string) {
      const view = await repo.markRead(caller.userId, id);
      if (!view) throw new AppError(404, "NOTIFICATION_NOT_FOUND", "Notification not found");
      announce(caller.userId);
      return view;
    },

    async markAllRead(caller: Caller) {
      const updated = await repo.markAllRead(caller.userId);
      if (updated > 0) announce(caller.userId);
      return { updated };
    },
  };
}

export type NotificationsService = ReturnType<typeof createNotificationsService>;
