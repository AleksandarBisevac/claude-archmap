import { Router } from 'express';
import { badRequest } from '../../errors.ts';
import { getOrder, placeOrder } from '../../services/orders.service.ts';
import { payOrder } from '../../services/payments.service.ts';
import { positiveInt, text } from '../input.ts';

export const ordersRouter = Router();

ordersRouter.post('/', async (req, res) => {
  const { email, fullName, items } = req.body ?? {};
  const orderId = await placeOrder({
    email: text(email, 'email').toLowerCase(),
    fullName: text(fullName, 'fullName'),
    quantities: readQuantities(items),
  });
  res.status(201).json({ orderId });
});

ordersRouter.get('/:orderId', async (req, res) => {
  res.json(await getOrder(positiveInt(req.params.orderId, 'orderId')));
});

ordersRouter.post('/:orderId/payments', async (req, res) => {
  const orderId = positiveInt(req.params.orderId, 'orderId');
  const paid = await payOrder(orderId, text(req.body?.cardToken, 'cardToken'));
  if (paid) res.status(201).json({ status: 'paid' });
  else res.status(402).json({ error: 'the card was declined' });
});

/** The copies wanted of each book. A book listed twice is added up, since an order holds one line per book. */
function readQuantities(items: unknown): Map<number, number> {
  if (!Array.isArray(items) || items.length === 0) throw badRequest('items must list at least one book');
  const quantities = new Map<number, number>();
  for (const item of items) {
    const bookId = positiveInt(item?.bookId, 'bookId');
    quantities.set(bookId, (quantities.get(bookId) ?? 0) + positiveInt(item?.quantity, 'quantity'));
  }
  return quantities;
}
