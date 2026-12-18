import type { Db } from '../db/pool.ts';

export type OrderStatus = 'placed' | 'reserved' | 'backordered' | 'paid';

export interface OrderItem {
  bookId: number;
  quantity: number;
  unitPriceCents: number;
}

export interface Order {
  id: number;
  status: OrderStatus;
  totalCents: number;
  customerEmail: string;
}

/** Add a customer, or update the name of the one who already has this email. Returns the customer's id. */
export async function saveCustomer(db: Db, email: string, fullName: string): Promise<number> {
  const { rows } = await db.query(
    `INSERT INTO customers (email, full_name) VALUES ($1, $2)
     ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name
     RETURNING id`,
    [email, fullName],
  );
  return rows[0].id;
}

export async function insertOrder(db: Db, customerId: number, totalCents: number): Promise<number> {
  const { rows } = await db.query('INSERT INTO orders (customer_id, total_cents) VALUES ($1, $2) RETURNING id', [
    customerId,
    totalCents,
  ]);
  return rows[0].id;
}

export async function insertOrderItem(db: Db, orderId: number, item: OrderItem): Promise<void> {
  await db.query('INSERT INTO order_items (order_id, book_id, quantity, unit_price_cents) VALUES ($1, $2, $3, $4)', [
    orderId,
    item.bookId,
    item.quantity,
    item.unitPriceCents,
  ]);
}

export async function findOrder(db: Db, id: number): Promise<Order | undefined> {
  const { rows } = await db.query(
    `SELECT o.id, o.status, o.total_cents AS "totalCents", c.email AS "customerEmail"
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
      WHERE o.id = $1`,
    [id],
  );
  return rows[0];
}

/** The items of an order in book order, so that two orders always lock the same books in the same sequence. */
export async function findOrderItems(db: Db, orderId: number): Promise<OrderItem[]> {
  const { rows } = await db.query(
    `SELECT book_id AS "bookId", quantity, unit_price_cents AS "unitPriceCents"
       FROM order_items
      WHERE order_id = $1
      ORDER BY book_id`,
    [orderId],
  );
  return rows;
}

/** Move an order from one status to another. False when it was not in `from`, so a repeated job changes nothing. */
export async function moveOrder(db: Db, id: number, from: OrderStatus, to: OrderStatus): Promise<boolean> {
  const { rowCount } = await db.query('UPDATE orders SET status = $3 WHERE id = $1 AND status = $2', [id, from, to]);
  return rowCount === 1;
}
