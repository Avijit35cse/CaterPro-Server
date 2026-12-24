import type { ObjectId } from "mongodb";
import { createNotification } from "./notification.repository.js";
import type {
  NotificationContextDocument,
  NotificationEventType,
  StoredNotificationDocument,
} from "./notification.types.js";

export interface SystemNotificationInput {
  readonly customerId: ObjectId;
  readonly eventType: NotificationEventType;
  readonly message: string;
  readonly context?: NotificationContextDocument;
}

/**
 * System-only in-app notification creation (P-NOT-03, BR-NOTIF-001/002).
 * Only Express domain services call this; no client endpoint creates notifications.
 */
export async function recordSystemNotification(
  input: SystemNotificationInput,
): Promise<StoredNotificationDocument> {
  const now = new Date();

  return createNotification({
    customerId: input.customerId,
    eventType: input.eventType,
    message: input.message,
    readState: "Unread",
    ...(input.context ? { context: input.context } : {}),
    createdAt: now,
    updatedAt: now,
  });
}
