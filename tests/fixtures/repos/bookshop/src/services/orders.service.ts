import { inTransaction, pool, type Db } from '../db/pool.ts';
import { badRequest, notFound } from '../errors.ts';
import { publishOrderPlaced } from '../queues/queues.ts';
import { findPrices, reserveStock } from '../repositories/catalog.repository.ts';
import {
  findOrder,
  findOrderItems,
  insertOrder,
  insertOrderItem,
  moveOrder,
  saveCustomer,
  type Order,
  type OrderItem,
} from '../repositories/orders.repository.ts';

export interface NewOrder {
  email: string;
  fullName: string;
  /** Copies wanted, by book id. */
  quantities: Map<number, number>;
}

/** Price and store an order, then tell the worker. Stock is reserved by the worker, so the customer does not wait for it. */
export async function placeOrder(input: NewOrder): Promise<number> {
  const orderId = await inTransaction(async (db) => {
    const prices = await findPrices(db, [...input.quantities.keys()]);
    const items: OrderItem[] = [];
    for (const [bookId, quantity] of input.quantities) {
      const unitPriceCents = prices.get(bookId);
      if (unitPriceCents === undefined) throw badRequest(`no book ${bookId}`);
      items.push({ bookId, quantity, unitPriceCents });
    }
    const totalCents = items.reduce((sum, item) => sum + item.quantity * item.unitPriceCents, 0);

    const customerId = await saveCustomer(db, input.email, input.fullName);
    const id = await insertOrder(db, customerId, totalCents);
    for (const item of items) await insertOrderItem(db, id, item);
    return id;
  });

  // Only after the commit: the worker must be able to read the order it is told about.
  await publishOrderPlaced(orderId);
  return orderId;
}

export async function getOrder(id: number): Promise<Order & { items: OrderItem[] }> {
  const order = await findOrder(pool, id);
  if (!order) throw notFound(`no order ${id}`);
  return { ...order, items: await findOrderItems(pool, id) };
}

class OutOfStock extends Error {}

/**
 * Reserve every item of a placed order, or none of them. The order ends up `reserved` or `backordered`. Safe to repeat:
 * an order that has already left `placed` is not touched again.
 */
export async function reserveOrder(orderId: number): Promise<void> {
  try {
    await inTransaction((db) => reserveItems(db, orderId));
  } catch (error) {
    if (!(error instanceof OutOfStock)) throw error;
    await moveOrder(pool, orderId, 'placed', 'backordered');
  }
}

async function reserveItems(db: Db, orderId: number): Promise<void> {
  if (!(await moveOrder(db, orderId, 'placed', 'reserved'))) return;
  for (const item of await findOrderItems(db, orderId)) {
    if (!(await reserveStock(db, item.bookId, item.quantity))) throw new OutOfStock();
  }
}
