export const ORDER_STATUSES = [
  'awaiting_payment',
  'pending',
  'confirmed',
  'packing',
  'shipped',
  'delivered',
  'cancelled',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CLIENT_ORDER_STATUSES = ['current', 'delivered', 'cancelled'] as const;

export type ClientOrderStatus = (typeof CLIENT_ORDER_STATUSES)[number];

/** Projects internal 7-state OrderStatus into the 3 client tabs (DL-02, STATE_TRANSITIONS L14). */
export function toClientStatus(status: OrderStatus): ClientOrderStatus {
  if (status === 'delivered') return 'delivered';
  if (status === 'cancelled') return 'cancelled';
  return 'current';
}
