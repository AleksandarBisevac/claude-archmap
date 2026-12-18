import { Router } from 'express';
import { getBook, listBooks } from '../../services/catalog.service.ts';
import { positiveInt } from '../input.ts';

export const booksRouter = Router();

booksRouter.get('/', async (req, res) => {
  const search = typeof req.query.search === 'string' ? req.query.search : '';
  res.json(await listBooks(search));
});

booksRouter.get('/:bookId', async (req, res) => {
  res.json(await getBook(positiveInt(req.params.bookId, 'bookId')));
});
