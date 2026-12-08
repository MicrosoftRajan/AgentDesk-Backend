import type { NotificationsRepository } from "../../src/modules/notifications/notifications.repository";
import type { NotificationView } from "../../src/modules/notifications/notifications.types";

export type NotificationFake = NotificationView & { userId: string };

/* In memory; keeps the one rule that matters: every call is limited to its user. */
export class FakeNotificationsRepository implements NotificationsRepository {
  readonly rows: NotificationFake[] = [];

  async list(userId: string, filter: { unreadOnly: boolean; limit: number; offset: number }) {
    const own = this.rows.filter((r) => r.userId === userId);
    const shown = (filter.unreadOnly ? own.filter((r) => !r.isRead) : own).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return {
      rows: shown.slice(filter.offset, filter.offset + filter.limit).map(({ userId: _u, ...v }) => v),
      total: shown.length,
      unread: own.filter((r) => !r.isRead).length,
    };
  }

  async markRead(userId: string, id: string) {
    const row = this.rows.find((r) => r.id === id && r.userId === userId);
    if (!row) return undefined;
    row.isRead = true;
    const { userId: _u, ...view } = row;
    return view;
  }

  async markAllRead(userId: string) {
    let n = 0;
    for (const r of this.rows) if (r.userId === userId && !r.isRead) (r.isRead = true), n++;
    return n;
  }
}
