import { paymentProvider } from '../config.ts';

export interface ChargeResult {
  ref: string;
  approved: boolean;
}

/**
 * Charge a card through the payment provider. `idempotencyKey` names the attempt: the provider charges once however
 * often the same key is sent, so a request that timed out can be repeated.
 */
export async function charge(idempotencyKey: string, amountCents: number, cardToken: string): Promise<ChargeResult> {
  const { url, key } = paymentProvider();
  const response = await fetch(`${url}/v1/charges`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
    body: JSON.stringify({ amount: amountCents, currency: 'EUR', source: cardToken }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`payment provider answered ${response.status}`);
  const body = (await response.json()) as { id: string; status: string };
  return { ref: body.id, approved: body.status === 'approved' };
}
