import express, { type ErrorRequestHandler } from 'express';
import { port } from '../config.ts';
import { pool } from '../db/pool.ts';
import { AppError } from '../errors.ts';
import { emailsQueue, ordersQueue } from '../queues/queues.ts';
import { booksRouter } from './routes/books.ts';
import { ordersRouter } from './routes/orders.ts';

// Express knows an error handler by its four parameters, so `_next` has to stay.
const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  if (error instanceof AppError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  console.error(`${req.method} ${req.path} failed`, error);
  res.status(500).json({ error: 'something went wrong' });
};

const app = express();

app.use(express.json());
app.get('/health', (_req, res) => {
  res.json({ ok: true });
});
app.use('/api/books', booksRouter);
app.use('/api/orders', ordersRouter);
app.use(express.static('web'));
app.use(errorHandler);

const server = app.listen(port, () => console.log(`api listening on ${port}`));

// Finish the requests in flight, then let go of the queues and the database.
process.once('SIGTERM', () => {
  server.close(async () => {
    await Promise.all([ordersQueue.close(), emailsQueue.close()]);
    await pool.end();
  });
});
