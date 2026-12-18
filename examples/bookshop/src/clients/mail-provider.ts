import { mailProvider } from '../config.ts';
import type { EmailJob } from '../queues/queues.ts';

/** Send one message through the mail provider. Throws when it is not accepted, so the queue tries again. */
export async function sendMail(email: EmailJob): Promise<void> {
  const { url, key, from } = mailProvider();
  const response = await fetch(`${url}/v1/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from, ...email }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`mail provider answered ${response.status}`);
}
