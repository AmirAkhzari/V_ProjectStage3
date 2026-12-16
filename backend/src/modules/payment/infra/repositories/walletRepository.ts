import type pg from 'pg';

export const APP_WALLET_LEDGER_LIMIT = 100;

export interface WalletAccountRow {
  balance: string | number;
}

export interface WalletLedgerRow {
  id: string;
  amount: string | number;
  kind: string;
  note: string | null;
  payment_id: string | null;
  order_id: string | null;
  created_at: Date | string;
}

export async function findActiveShopkeeperStatus(
  client: pg.PoolClient,
  shopkeeperId: string,
): Promise<string | null> {
  const { rows } = await client.query<{ status: string }>(
    `SELECT status FROM customers.shopkeepers WHERE id = $1`,
    [shopkeeperId],
  );
  return rows[0]?.status ?? null;
}

export async function findWalletBalance(
  client: pg.PoolClient,
  shopkeeperId: string,
): Promise<WalletAccountRow | null> {
  const { rows } = await client.query<WalletAccountRow>(
    `SELECT balance
       FROM payment.wallet_accounts
      WHERE shopkeeper_id = $1 AND shopkeeper_id IS NOT NULL
      LIMIT 1`,
    [shopkeeperId],
  );
  return rows[0] ?? null;
}

export async function listWalletLedger(
  client: pg.PoolClient,
  shopkeeperId: string,
  limit: number = APP_WALLET_LEDGER_LIMIT,
): Promise<WalletLedgerRow[]> {
  const { rows } = await client.query<WalletLedgerRow>(
    `SELECT l.id::text AS id, l.amount, l.kind, l.note,
            l.payment_id::text AS payment_id, l.order_id::text AS order_id, l.created_at
       FROM payment.wallet_ledger l
      WHERE l.shopkeeper_id = $1 AND l.shopkeeper_id IS NOT NULL
      ORDER BY l.created_at DESC, l.id DESC
      LIMIT $2`,
    [shopkeeperId, limit],
  );
  return rows;
}
