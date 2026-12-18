-- One row per attempt to pay for an order.
CREATE TABLE payments (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id      integer NOT NULL REFERENCES orders (id),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'declined')),
  amount_cents  integer NOT NULL CHECK (amount_cents > 0),
  provider_ref  text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- An order has at most one attempt that is open or paid. Declined attempts stay as history.
CREATE UNIQUE INDEX payments_one_live_attempt ON payments (order_id) WHERE status IN ('pending', 'succeeded');
