import { badRequest } from '../errors.ts';

/** A positive whole number from a path or a body. */
export function positiveInt(value: unknown, name: string): number {
  const number = typeof value === 'string' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) {
    throw badRequest(`${name} must be a positive whole number`);
  }
  return number;
}

/** Text that is not blank, without the space around it. */
export function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw badRequest(`${name} is required`);
  return value.trim();
}
