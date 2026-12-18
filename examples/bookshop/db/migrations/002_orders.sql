-- Customers and what they ordered.
CREATE TABLE customers (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email       text NOT NULL UNIQUE,
  full_name   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE orders (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id  integer NOT NULL REFERENCES customers (id),
  status       text NOT NULL DEFAULT 'placed' CHECK (status IN ('placed', 'reserved', 'backordered', 'paid')),
  total_cents  integer NOT NULL CHECK (total_cents > 0),
  placed_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX orders_customer_id ON orders (customer_id);

-- unit_price_cents is copied from the book, so a later price change does not rewrite old orders.
CREATE TABLE order_items (
  order_id          integer NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  book_id           integer NOT NULL REFERENCES books (id),
  quantity          integer NOT NULL CHECK (quantity > 0),
  unit_price_cents  integer NOT NULL CHECK (unit_price_cents > 0),
  PRIMARY KEY (order_id, book_id)
);
