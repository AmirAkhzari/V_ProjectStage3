/**
 * A15/A34 payment vocabulary. `kind` and `status` are closed sets stored as text with a check
 * constraint (0022), so a typo in code fails the insert instead of inventing a state.
 *
 * The app contract names the kinds `order`/`wallet_topup`/`subscription`; only `subscription` exists
 * today, but the mapping is written now so A34's answer never has to change shape when orders and
 * wallet top-ups land.
 */
export type PaymentKind = 'subscription';

export type PaymentStatus = 'pending' | 'paid' | 'failed' | 'cancelled';

export type AppPaymentKind = 'order' | 'wallet_topup' | 'subscription';

/**
 * The frozen v1.2.0 `PaymentStatus` enum — the wire vocabulary A34 answers in. It is deliberately not
 * the stored one: the database says `paid`/`cancelled` (the lifecycle our own code moves through),
 * the contract says `success`/`expired` (what the PWA and any generated client understand).
 * `pending_verification` is a contract state no row carries today; A36 reports it as a 409 instead.
 */
export type AppPaymentStatus =
  'pending' | 'pending_verification' | 'success' | 'failed' | 'expired';

export interface PaymentRow {
  id: string;
  kind: PaymentKind;
  amount: number;
  status: PaymentStatus;
  created_at: Date;
}

export interface PaymentView {
  id: string;
  kind: AppPaymentKind;
  amount: number;
  status: AppPaymentStatus;
  createdAt: string;
}

/** A34's answer: the shop's own payment, in the vocabulary the PWA's payment screens read. */
export function toPaymentView(row: PaymentRow): PaymentView {
  return {
    id: row.id,
    kind: appKind(row.kind),
    amount: row.amount,
    status: appStatus(row.status),
    createdAt: row.created_at.toISOString(),
  };
}

function appKind(kind: PaymentKind): AppPaymentKind {
  return kind === 'subscription' ? 'subscription' : 'order';
}

function appStatus(status: PaymentStatus): AppPaymentStatus {
  switch (status) {
    case 'paid':
      return 'success';
    case 'cancelled':
      return 'expired';
    default:
      return status;
  }
}
