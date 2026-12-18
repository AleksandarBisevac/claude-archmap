import type { Job } from 'bullmq';
import { sendMail } from '../clients/mail-provider.ts';
import { publishEmail, type EmailJob, type OrderPlacedJob } from '../queues/queues.ts';
import { getOrder, reserveOrder } from '../services/orders.service.ts';

/** Reserve the stock of a new order and tell the customer how it went. */
export async function handleOrderPlaced(job: Job<OrderPlacedJob>): Promise<void> {
  const { orderId } = job.data;
  await reserveOrder(orderId);

  const order = await getOrder(orderId);
  const text =
    order.status === 'backordered'
      ? 'A book in your order is out of stock. We will write again when it is back.'
      : 'Your books are set aside. You can pay for the order now.';
  await publishEmail({ to: order.customerEmail, subject: `Your order ${orderId}`, text });
}

export async function handleSendEmail(job: Job<EmailJob>): Promise<void> {
  await sendMail(job.data);
}
