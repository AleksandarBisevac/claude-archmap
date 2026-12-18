import type { Db } from '../db/pool.ts';

export interface Book {
  id: number;
  title: string;
  author: string;
  isbn: string;
  priceCents: number;
  available: number;
}

/** Books whose title or author contains `search`; an empty search lists them all. */
export async function searchBooks(db: Db, search: string): Promise<Book[]> {
  const { rows } = await db.query(
    `SELECT b.id, b.title, a.name AS author, b.isbn, b.price_cents AS "priceCents",
            COALESCE(i.on_hand - i.reserved, 0) AS available
       FROM books b
       JOIN authors a ON a.id = b.author_id
       LEFT JOIN inventory i ON i.book_id = b.id
      WHERE strpos(lower(b.title), lower($1)) > 0 OR strpos(lower(a.name), lower($1)) > 0
      ORDER BY b.title
      LIMIT 50`,
    [search],
  );
  return rows;
}

export async function findBook(db: Db, id: number): Promise<Book | undefined> {
  const { rows } = await db.query(
    `SELECT b.id, b.title, a.name AS author, b.isbn, b.price_cents AS "priceCents",
            COALESCE(i.on_hand - i.reserved, 0) AS available
       FROM books b
       JOIN authors a ON a.id = b.author_id
       LEFT JOIN inventory i ON i.book_id = b.id
      WHERE b.id = $1`,
    [id],
  );
  return rows[0];
}

/** The current price of each of these books, by book id. A book that does not exist is absent. */
export async function findPrices(db: Db, bookIds: number[]): Promise<Map<number, number>> {
  const { rows } = await db.query('SELECT id, price_cents FROM books WHERE id = ANY($1)', [bookIds]);
  return new Map(rows.map((row) => [row.id, row.price_cents]));
}

/** Promise `quantity` copies to an order. False when the shelf does not hold enough; nothing is changed then. */
export async function reserveStock(db: Db, bookId: number, quantity: number): Promise<boolean> {
  const { rowCount } = await db.query(
    'UPDATE inventory SET reserved = reserved + $2 WHERE book_id = $1 AND on_hand - reserved >= $2',
    [bookId, quantity],
  );
  return rowCount === 1;
}
