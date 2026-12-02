import { index, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** Owned exclusively by the `notification` module. */
export const notificationSchema = pgSchema('notification');

/** 0012: read by the driver through `app.driver_id`; the app role may only stamp `read_at`. */
export const driverNotifications = notificationSchema.table(
  'driver_notifications',
  {
    id: uuid('id').primaryKey(),
    driverId: uuid('driver_id').notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    deliveryId: uuid('delivery_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    readAt: timestamp('read_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [index('driver_notifications_driver_created_idx').on(table.driverId, table.createdAt)],
);
