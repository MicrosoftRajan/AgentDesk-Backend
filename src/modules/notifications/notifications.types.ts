/* What the notifications API returns (plan 39b). A person only ever sees their own rows. No user
or profile IDs, and no AI action IDs, are sent. */
import type { NotificationType, UserRole } from "../../models/enums";

export type Caller = { userId: string; role: UserRole };

export type NotificationView = {
  id: string;
  type: NotificationType;
  title: string;
  message: string;
  isRead: boolean;
  createdAt: string;
  /* The visit it's about, so the app can open it. */
  appointmentId: string | null;
};
