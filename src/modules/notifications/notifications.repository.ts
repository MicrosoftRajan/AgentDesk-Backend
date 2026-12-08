import { and, count, desc, eq, type SQL } from "drizzle-orm";
import type { Database } from "../../config/database";
import { notifications } from "../../models";
import type { NotificationView } from "./notifications.types";

/* Every statement is limited to one login (user_id = the caller) inside the SQL itself. */
export interface NotificationsRepository {
  list(userId: string, filter: { unreadOnly: boolean; limit: number; offset: number }): Promise<{ rows: NotificationView[]; total: number; unread: number }>;
  /* Marks one of the user's own notifications read. Undefined when it isn't theirs (or doesn't exist). */
  markRead(userId: string, id: string): Promise<NotificationView | undefined>;
  /* Marks all the user's unread notifications read; returns how many changed. */
  markAllRead(userId: string): Promise<number>;
}

type Db = Database["db"];

const columns = {
  id: notifications.id,
  type: notifications.type,
  title: notifications.title,
  message: notifications.message,
  isRead: notifications.isRead,
  createdAt: notifications.createdAt,
  appointmentId: notifications.relatedAppointmentId,
};

type Row = { id: string; type: NotificationView["type"]; title: string; message: string; isRead: boolean; createdAt: Date; appointmentId: string | null };
const toView = (r: Row): NotificationView => ({ ...r, createdAt: r.createdAt.toISOString() });

export function createDrizzleNotificationsRepository(db: Db): NotificationsRepository {
  return {
    async list(userId, filter) {
      const own = eq(notifications.userId, userId);
      const unreadOwn = and(own, eq(notifications.isRead, false));
      const where: SQL | undefined = filter.unreadOnly ? unreadOwn : own;
      const [rows, [totalRow], [unreadRow]] = await Promise.all([
        db.select(columns).from(notifications).where(where).orderBy(desc(notifications.createdAt), desc(notifications.id)).limit(filter.limit).offset(filter.offset),
        db.select({ n: count() }).from(notifications).where(where),
        db.select({ n: count() }).from(notifications).where(unreadOwn),
      ]);
      return { rows: rows.map(toView), total: totalRow?.n ?? 0, unread: unreadRow?.n ?? 0 };
    },

    async markRead(userId, id) {
      const [row] = await db
        .update(notifications)
        .set({ isRead: true })
        .where(and(eq(notifications.id, id), eq(notifications.userId, userId)))
        .returning(columns);
      return row ? toView(row) : undefined;
    },

    async markAllRead(userId) {
      const rows = await db
        .update(notifications)
        .set({ isRead: true })
        .where(and(eq(notifications.userId, userId), eq(notifications.isRead, false)))
        .returning({ id: notifications.id });
      return rows.length;
    },
  };
}
