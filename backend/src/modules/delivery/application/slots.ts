import type pg from 'pg';
import { z } from 'zod';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import type { MembershipApi } from '../../membership/api.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SLOT_TIME = /^\d{2}:\d{2}$/;

const DEFAULT_DAYS: Record<string, string[]> = {
  '0': ['09:45', '11:15', '14:15', '16:15'],
  '1': ['09:45', '11:15', '14:15', '16:15'],
  '2': ['09:45', '11:15', '14:15', '16:15'],
  '3': ['09:45', '11:15', '14:15', '16:15'],
  '4': ['09:45', '11:15', '14:15', '16:15'],
  '5': ['09:45', '11:15'],
  '6': [],
};

export interface DeliverySlotConfigView {
  distributorId: string;
  days: Record<string, string[]>;
  capacityPerSlot: number;
  holidays: string[];
}

export interface AppSlotTime {
  id: string;
  time: string;
  minutes: number;
  available: boolean;
}

export interface AppSlotDay {
  key: string;
  offset: number;
  title: string;
  dateLabel: string;
  available: boolean;
  times: AppSlotTime[];
}

const slotConfigSchema = z
  .object({
    days: z.record(z.string(), z.array(z.string().regex(SLOT_TIME)).max(24)),
    capacityPerSlot: z.number().int().min(1).max(1000),
    holidays: z.array(z.string().regex(ISO_DATE)).max(365),
  })
  .strict();

export function parseSlotConfigBody(body: unknown): Omit<DeliverySlotConfigView, 'distributorId'> {
  const parsed = slotConfigSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
  }
  return parsed.data;
}

function assertStaffDistributorScope(tenant: TenantContext, distributorId: string): string {
  if (!UUID.test(distributorId)) {
    throw new AppError('NOT_FOUND', 404, 'Resource not found');
  }
  const normalized = distributorId.toLowerCase();
  if (
    tenant.subjectType !== 'staff' ||
    (!tenant.isPlatform && tenant.distributorId?.toLowerCase() !== normalized)
  ) {
    throw new AppError('FORBIDDEN', 403, 'Forbidden');
  }
  return normalized;
}

export async function getAdminSlotConfig(
  pool: pg.Pool,
  tenant: TenantContext,
  distributorId: string,
): Promise<DeliverySlotConfigView> {
  const distId = assertStaffDistributorScope(tenant, distributorId);
  return withTenant(pool, tenant, async ({ client }) => {
    const { rows } = await client.query<{
      days: Record<string, string[]>;
      capacityPerSlot: number;
      holidays: string[];
    }>(
      `SELECT days, capacity_per_slot AS "capacityPerSlot", holidays
       FROM delivery.slot_configs
       WHERE distributor_id = $1`,
      [distId],
    );
    const row = rows[0];
    return {
      distributorId: distId,
      days: row?.days ?? DEFAULT_DAYS,
      capacityPerSlot: row?.capacityPerSlot ?? 20,
      holidays: row?.holidays ?? [],
    };
  });
}

export async function saveAdminSlotConfig(
  pool: pg.Pool,
  tenant: TenantContext,
  distributorId: string,
  input: Omit<DeliverySlotConfigView, 'distributorId'>,
): Promise<DeliverySlotConfigView> {
  const distId = assertStaffDistributorScope(tenant, distributorId);
  return withTenant(pool, tenant, async ({ client }) => {
    await client.query(
      `INSERT INTO delivery.slot_configs (distributor_id, days, capacity_per_slot, holidays, updated_at)
       VALUES ($1, $2::jsonb, $3, $4::jsonb, now())
       ON CONFLICT (distributor_id) DO UPDATE
         SET days = EXCLUDED.days,
             capacity_per_slot = EXCLUDED.capacity_per_slot,
             holidays = EXCLUDED.holidays,
             updated_at = now()`,
      [distId, JSON.stringify(input.days), input.capacityPerSlot, JSON.stringify(input.holidays)],
    );
    return {
      distributorId: distId,
      ...input,
    };
  });
}

function slotMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

const WEEKDAY_TITLES = ['یکشنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنجشنبه', 'جمعه', 'شنبه'];

export async function getAppDistributorSlots(
  pool: pg.Pool,
  membershipApi: MembershipApi,
  tenant: TenantContext,
  distributorId: string,
): Promise<AppSlotDay[]> {
  if (tenant.subjectType !== 'shopkeeper' || !tenant.shopkeeperId) {
    throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
  }
  if (!UUID.test(distributorId)) {
    throw new AppError('NOT_FOUND', 404, 'Resource not found');
  }
  const distId = distributorId.toLowerCase();
  const entitlement = await membershipApi.getEntitlement(pool, tenant);
  if (!entitlement) {
    throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
  }
  if (entitlement.plan === 'free' && entitlement.primaryDistributorId?.toLowerCase() !== distId) {
    throw new AppError('FORBIDDEN', 403, 'Forbidden');
  }

  return withTenant(pool, tenant, async ({ client }) => {
    const distCheck = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM tenancy.distributors WHERE id = $1 AND status = 'active'`,
      [distId],
    );
    if (!distCheck.rows[0]) {
      throw new AppError('NOT_FOUND', 404, 'Resource not found');
    }

    const cfgRes = await client.query<{
      days: Record<string, string[]>;
      capacityPerSlot: number;
      holidays: string[];
    }>(
      `SELECT days, capacity_per_slot AS "capacityPerSlot", holidays
       FROM delivery.slot_configs
       WHERE distributor_id = $1`,
      [distId],
    );
    const daysTemplate = cfgRes.rows[0]?.days ?? DEFAULT_DAYS;
    const capacity = cfgRes.rows[0]?.capacityPerSlot ?? 20;
    const holidays = new Set(cfgRes.rows[0]?.holidays ?? []);

    const resRows = await client.query<{
      deliveryDate: string;
      deliverySlot: string;
      reservedCount: number;
    }>(
      `SELECT delivery_date::text AS "deliveryDate", delivery_slot AS "deliverySlot", reserved_count AS "reservedCount"
       FROM delivery.slot_reservations
       WHERE distributor_id = $1
         AND delivery_date >= CURRENT_DATE
         AND delivery_date < CURRENT_DATE + 7`,
      [distId],
    );
    const reservedMap = new Map<string, number>();
    for (const r of resRows.rows) {
      reservedMap.set(`${r.deliveryDate}|${r.deliverySlot}`, r.reservedCount);
    }

    const out: AppSlotDay[] = [];
    const now = new Date();
    for (let offset = 0; offset < 7; offset += 1) {
      const d = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset),
      );
      const key = d.toISOString().slice(0, 10);
      // JS getUTCDay(): 0=Sun..6=Sat -> Saturday=0..Friday=6 for Persian week
      const persianDayIdx = String((d.getUTCDay() + 1) % 7);
      const isHoliday = holidays.has(key);
      const slotList = isHoliday ? [] : (daysTemplate[persianDayIdx] ?? []);
      const times: AppSlotTime[] = slotList.map((time) => {
        const used = reservedMap.get(`${key}|${time}`) ?? 0;
        return {
          id: `${key}-${time}`,
          time,
          minutes: slotMinutes(time),
          available: used < capacity,
        };
      });
      const available = !isHoliday && times.some((t) => t.available);
      out.push({
        key,
        offset,
        title:
          offset === 0 ? 'امروز' : offset === 1 ? 'فردا' : (WEEKDAY_TITLES[d.getUTCDay()] ?? key),
        dateLabel: key,
        available,
        times,
      });
    }
    return out;
  });
}
