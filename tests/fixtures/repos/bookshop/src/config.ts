// Settings come from the environment. A missing one stops the process when it is first needed, not halfway through an order.
function required(name: string, value: string | undefined): string {
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export const port = Number(process.env.PORT ?? 3000);

export const databaseUrl = required('DATABASE_URL', process.env.DATABASE_URL);

export const queueConnection = { host: process.env.QUEUE_HOST ?? 'localhost', port: 6379 };

// The API only talks to the payment provider and the worker only to the mail provider, so each reads its own settings.
export const paymentProvider = () => ({
  url: required('PAYMENT_PROVIDER_URL', process.env.PAYMENT_PROVIDER_URL),
  key: required('PAYMENT_PROVIDER_KEY', process.env.PAYMENT_PROVIDER_KEY),
});

export const mailProvider = () => ({
  url: required('MAIL_PROVIDER_URL', process.env.MAIL_PROVIDER_URL),
  key: required('MAIL_PROVIDER_KEY', process.env.MAIL_PROVIDER_KEY),
  from: required('MAIL_FROM', process.env.MAIL_FROM),
});
