import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import {
  APP_WALLET_LEDGER_LIMIT,
  findActiveShopkeeperStatus,
  findWalletBalance,
  listWalletLedger,
  type WalletLedgerRow,
} from '../infra/repositories/walletRepository.js';

export const WALLET_LEDGER_KINDS = ['topup', 'order', 'adjustment', 'refund'] as const;
export type WalletLedgerKind = (typeof WALLET_LEDGER_KINDS)[number];

export interface AppWalletTransaction {
  id: string;
  amount: number;
  kind: WalletLedgerKind;
  status: 'success';
  note: string | null;
  paymentId: string | null;
  orderId: string | null;
  createdAt: string;
}

export interface AppWalletView {
  balance: number;
  transactions: AppWalletTransaction[];
}

export function parseNonNegativeSafeInt(raw: string | number): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new AppError('INTERNAL', 500, 'Internal server error');
  }
  return value;
}

export function parseSignedSafeInt(raw: string | number): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value === 0) {
    throw new AppError('INTERNAL', 500, 'Internal server error');
  }
  return value;
}

export function mapWalletTransaction(row: WalletLedgerRow): AppWalletTransaction {
  if (!(WALLET_LEDGER_KINDS as readonly string[]).includes(row.kind)) {
    throw new AppError('INTERNAL', 500, 'Internal server error');
  }
  const d = row.created_at;
  const createdAt = (d instanceof Date ? d : new Date(d)).toISOString();
  return {
    id: row.id,
    amount: parseSignedSafeInt(row.amount),
    kind: row.kind as WalletLedgerKind,
    status: 'success',
    note: row.note,
    paymentId: row.payment_id,
    orderId: row.order_id,
    createdAt,
  };
}

/**
 * A37: returns the shopkeeper's wallet balance and recent ledger transactions inside one tenant
 * transaction (`wallet_accounts_shopkeeper_read` + `wallet_ledger_shopkeeper_read`, migration 0034).
 * An active shopkeeper with no `wallet_accounts` row yet receives `{ balance: 0, transactions: [] }`.
 */
export async function getMyWallet(pool: pg.Pool, tenant: TenantContext): Promise<AppWalletView> {
  const shopkeeperId = tenant.shopkeeperId;
  if (!shopkeeperId) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');

  return withTenant(pool, tenant, async ({ client }) => {
    if ((await findActiveShopkeeperStatus(client, shopkeeperId)) !== 'active') {
      throw new AppError('NOT_FOUND', 404, 'Resource not found');
    }
    const account = await findWalletBalance(client, shopkeeperId);
    const ledger = await listWalletLedger(client, shopkeeperId, APP_WALLET_LEDGER_LIMIT);
    return {
      balance: account ? parseNonNegativeSafeInt(account.balance) : 0,
      transactions: ledger.map(mapWalletTransaction),
    };
  });
}
