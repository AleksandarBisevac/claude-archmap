import { pool } from '../db/pool.ts';
import { notFound } from '../errors.ts';
import { findBook, searchBooks, type Book } from '../repositories/catalog.repository.ts';

export const listBooks = (search: string): Promise<Book[]> => searchBooks(pool, search);

export async function getBook(id: number): Promise<Book> {
  const book = await findBook(pool, id);
  if (!book) throw notFound(`no book ${id}`);
  return book;
}
