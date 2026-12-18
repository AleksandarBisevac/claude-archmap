import { Queue } from 'bullmq';
import { queueConnection } from '../config.ts';

export interface OrderPlacedJob {
  orderId: number;
}

export interface EmailJob {
  to: string;
  subject: string;
  text: string;
}

const retries = { attempts: 5, backoff: { type: 'exponential', delay: 1000 } };

export const ordersQueue = new Queue<OrderPlacedJob>('orders', { connection: queueConnection });
export const emailsQueue = new Queue<EmailJob>('emails', { connection: queueConnection });

export async function publishOrderPlaced(orderId: number): Promise<void> {
  await ordersQueue.add('order-placed', { orderId }, retries);
}

export async function publishEmail(email: EmailJob): Promise<void> {
  await emailsQueue.add('send-email', email, retries);
}
