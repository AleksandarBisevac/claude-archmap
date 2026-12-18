import type { Db } from '../db/pool.ts';

export interface Payment {
  id: number;
  status: 'pending' | 'succeeded' | 'declined';
}

/** Open an attempt to pay for an order, or return the one that is already open or paid. */
export async function openPayment(db: Db, orderId: number, amountCents: number): Promise<Payment> {
  const { rows } = await db.query(
    `INSERT INTO payments (order_id, amount_cents) VALUES ($1, $2)
     ON CONFLICT (order_id) WHERE status IN ('pending', 'succeeded')
     DO UPDATE SET amount_cents = EXCLUDED.amount_cents
     RETURNING id, status`,
    [orderId, amountCents],
  );
  return rows[0];
}

export async function closePayment(
  db: Db,
  id: number,
  status: 'succeeded' | 'declined',
  providerRef: string,
): Promise<void> {
  await db.query('UPDATE payments SET status = $2, provider_ref = $3 WHERE id = $1', [id, status, providerRef]);
}
