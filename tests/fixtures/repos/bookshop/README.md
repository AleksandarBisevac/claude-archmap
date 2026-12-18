# Bookshop: a fictional demo for archmap

This is a **fictional demo** application. It exists so that archmap has a small, realistic codebase with a database
to draw: routes, services, SQL, a queue, a worker and two outside providers. The shop, its data and its providers are
made up.

- **It is never run.** No test or workflow of this repository starts it, builds it or imports it.
- **Its `package.json` dependencies are never installed by this repository.** archmap itself has no npm dependencies;
  the ones listed here only make the example read like a real service.
- **Its workflow is never triggered.** GitHub only runs workflows from `.github/workflows/` at the root of a
  repository, so `tests/fixtures/repos/bookshop/.github/workflows/ci.yml` is there to be read.

## What it does

A customer browses books, places an order and pays for it.

1. The web client posts the order to the API. The API prices it, writes `orders` and `order_items`, and puts an
   `order-placed` job on the `orders` queue.
2. The worker takes the job and reserves stock in `inventory`. The order becomes `reserved`, or `backordered` when a
   book is short. Either way it puts a job on the `emails` queue.
3. The same worker process takes the email job and sends the message through the mail provider.
4. The customer pays a reserved order. The API records the attempt in `payments` and charges the payment provider over
   HTTP. The order becomes `paid`.

## Where things are

| Path | What is there |
| --- | --- |
| `web/` | Browser client: plain HTML and JavaScript modules that call the API |
| `src/api/` | Express server, its routes and the checks on their input |
| `src/services/` | The rules: pricing an order, reserving stock, taking a payment |
| `src/repositories/` | All SQL, one file per group of tables |
| `src/queues/` | The two BullMQ queues and the jobs they carry |
| `src/worker/` | The process that consumes both queues |
| `src/clients/` | HTTP clients of the payment and mail providers |
| `db/migrations/` | The PostgreSQL schema: seven tables |
| `docker-compose.yml` | API, worker, PostgreSQL and the Redis behind the queues |

## Tables

`authors` ← `books` ← `inventory`, `customers` ← `orders` ← `order_items` (which also points at `books`), and
`orders` ← `payments`.

## Left out on purpose

Sign-in, an outbox for the queue, refunds and shipping. A real shop needs them; a readable example does not.
