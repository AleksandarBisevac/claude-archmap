import pg from 'pg';
import { databaseUrl } from '../config.ts';

export const pool = new pg.Pool({ connectionString: databaseUrl });

/** What a repository needs to run a query: the pool, or the one connection of a transaction. */
export type Db = Pick<pg.PoolClient, 'query'>;

/** Run `work` in one transaction: committed when it returns, rolled back when it throws. */
export async function inTransaction<T>(work: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
