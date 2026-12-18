import { charge } from '../clients/payment-provider.ts';
import { inTransaction, pool } from '../db/pool.ts';
import { conflict } from '../errors.ts';
import { moveOrder } from '../repositories/orders.repository.ts';
import { closePayment, openPayment } from '../repositories/payments.repository.ts';
import { getOrder } from './orders.service.ts';

/** Take the payment for a reserved order. Returns false when the provider declines the card. */
export async function payOrder(orderId: number, cardToken: string): Promise<boolean> {
  const order = await getOrder(orderId);
  if (order.status !== 'reserved') throw conflict(`order ${orderId} is ${order.status}, so it cannot be paid`);

  // The attempt is stored before the charge. If the provider does not answer, the next try finds the same attempt and
  // sends the same key, and the customer is not charged twice.
  const payment = await openPayment(pool, orderId, order.totalCents);
  if (payment.status === 'succeeded') throw conflict(`order ${orderId} is already paid`);
  const result = await charge(`payment-${payment.id}`, order.totalCents, cardToken);

  await inTransaction(async (db) => {
    await closePayment(db, payment.id, result.approved ? 'succeeded' : 'declined', result.ref);
    if (result.approved) await moveOrder(db, orderId, 'reserved', 'paid');
  });
  return result.approved;
}
