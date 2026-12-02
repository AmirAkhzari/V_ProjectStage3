import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';

/** Mirrors `DriverNotification` in the driver frontend. */
export interface DriverNotificationView {
  id: string;
  kind: string;
  title: string;
  body: string;
  deliveryId: string | null;
  createdAt: string;
  readAt: string | null;
}

/** The contract has no paging parameters, so the newest 50 keep the payload bounded. */
const LIST_LIMIT = 50;

interface NotificationRow {
  id: string;
  kind: string;
  title: string;
  body: string;
  delivery_id: string | null;
  created_at: Date;
  read_at: Date | null;
}

/**
 * C9: the only scope is the session driver. Both statements run in `withTenant`, so RLS
 * restricts them to `app.driver_id` rows without a client-supplied id.
 */
export async function listDriverNotifications(
  pool: pg.Pool,
  tenant: TenantContext,
): Promise<DriverNotificationView[]> {
  const found = await withTenant(pool, tenant, ({ client }) =>
    client.query<NotificationRow>(
      `SELECT id, kind, title, body, delivery_id, created_at, read_at
         FROM notification.driver_notifications
        ORDER BY created_at DESC
        LIMIT $1`,
      [LIST_LIMIT],
    ),
  );
  return found.rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    deliveryId: row.delivery_id,
    createdAt: row.created_at.toISOString(),
    readAt: row.read_at?.toISOString() ?? null,
  }));
}

/** C10: `null` marks every unread row; an id list marks only those. Both are RLS-scoped. */
export async function markDriverNotificationsRead(
  pool: pg.Pool,
  tenant: TenantContext,
  ids: readonly string[] | null,
): Promise<number> {
  const updated = await withTenant(pool, tenant, ({ client }) =>
    client.query(
      `UPDATE notification.driver_notifications
          SET read_at = now()
        WHERE read_at IS NULL
          AND ($1::uuid[] IS NULL OR id = ANY($1::uuid[]))`,
      [ids],
    ),
  );
  return updated.rowCount ?? 0;
}
