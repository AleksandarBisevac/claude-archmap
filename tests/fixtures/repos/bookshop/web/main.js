import { createOrder, createPayment, fetchBooks, fetchOrder } from './api.js';

const searchForm = document.querySelector('#search');
const orderForm = document.querySelector('#order');
const paymentForm = document.querySelector('#payment');
const books = document.querySelector('#books');
const message = document.querySelector('#message');

let orderId;

const price = (cents) => new Intl.NumberFormat('en', { style: 'currency', currency: 'EUR' }).format(cents / 100);

function bookOption(book) {
  const label = document.createElement('label');
  const input = document.createElement('input');
  Object.assign(input, { type: 'radio', name: 'bookId', value: book.id, required: true });
  label.append(input, ` ${book.title} by ${book.author}, ${price(book.priceCents)} (${book.available} in stock)`);
  return label;
}

async function showBooks(search) {
  books.replaceChildren(...(await fetchBooks(search)).map(bookOption));
}

/** Run `action` when the form is sent, and show what went wrong if it fails. */
function onSubmit(form, action) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      await action(new FormData(form));
    } catch (error) {
      message.textContent = error.message;
    }
  });
}

onSubmit(searchForm, (data) => showBooks(data.get('search')));

onSubmit(orderForm, async (data) => {
  const items = [{ bookId: Number(data.get('bookId')), quantity: Number(data.get('quantity')) }];
  const created = await createOrder({ email: data.get('email'), fullName: data.get('fullName'), items });
  orderId = created.orderId;
  paymentForm.hidden = false;
  message.textContent = `Order ${orderId} is placed. We are setting your books aside.`;
});

onSubmit(paymentForm, async () => {
  const order = await fetchOrder(orderId);
  if (order.status === 'placed') {
    message.textContent = 'Your books are not set aside yet. Try again in a moment.';
    return;
  }
  // A real shop gets this token from the payment provider's own card form.
  await createPayment(orderId, 'demo-card-token');
  paymentForm.hidden = true;
  message.textContent = `Order ${orderId} is paid. Thank you!`;
});

showBooks('').catch((error) => {
  message.textContent = error.message;
});
