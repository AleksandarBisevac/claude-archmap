-- The catalogue and what is on the shelves.
CREATE TABLE authors (
  id    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name  text NOT NULL
);

CREATE TABLE books (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  author_id    integer NOT NULL REFERENCES authors (id),
  title        text NOT NULL,
  isbn         text NOT NULL UNIQUE,
  price_cents  integer NOT NULL CHECK (price_cents > 0)
);

CREATE INDEX books_author_id ON books (author_id);

-- on_hand is what the shelf holds; reserved is the part already promised to orders.
CREATE TABLE inventory (
  book_id   integer PRIMARY KEY REFERENCES books (id) ON DELETE CASCADE,
  on_hand   integer NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved  integer NOT NULL DEFAULT 0 CHECK (reserved >= 0 AND reserved <= on_hand)
);
