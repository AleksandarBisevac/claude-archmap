// The background process: consumes the `orders` and `emails` queues.
import { Worker } from 'bullmq';
import { queueConnection } from '../config.ts';
import { pool } from '../db/pool.ts';
import { emailsQueue, ordersQueue, type EmailJob, type OrderPlacedJob } from '../queues/queues.ts';
import { handleOrderPlaced, handleSendEmail } from './handlers.ts';

const ordersWorker = new Worker<OrderPlacedJob>('orders', handleOrderPlaced, { connection: queueConnection });
const emailsWorker = new Worker<EmailJob>('emails', handleSendEmail, { connection: queueConnection, concurrency: 5 });

for (const worker of [ordersWorker, emailsWorker]) {
  worker.on('failed', (job, error) => console.error(`${worker.name} job ${job?.id} failed`, error));
}

// Finish the jobs in hand, then let go of the queue and the database.
process.once('SIGTERM', async () => {
  await Promise.all([ordersWorker.close(), emailsWorker.close()]);
  await Promise.all([ordersQueue.close(), emailsQueue.close()]);
  await pool.end();
});
