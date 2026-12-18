// The calls the page makes to the bookshop API.

async function readJson(response) {
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body;
}

const jsonBody = (body) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export async function fetchBooks(search) {
  return readJson(await fetch(`/api/books?search=${encodeURIComponent(search)}`));
}

export async function createOrder(order) {
  return readJson(await fetch('/api/orders', jsonBody(order)));
}

export async function fetchOrder(orderId) {
  return readJson(await fetch(`/api/orders/${orderId}`));
}

export async function createPayment(orderId, cardToken) {
  return readJson(await fetch(`/api/orders/${orderId}/payments`, jsonBody({ cardToken })));
}
