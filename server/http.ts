// Shared request helpers: typed HTTP errors and zod validation.
import type { Request } from 'express';
import { z } from 'zod';

const idSchema = z.coerce.number().int().positive();

export class HttpError extends Error {
  status: number;
  details?: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function parse<T extends z.ZodType>(schema: T, data: unknown): z.output<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new HttpError(400, 'Validation failed', z.flattenError(result.error as z.ZodError<Record<string, unknown>>));
  }
  return result.data;
}

export const parseId = (req: Request, param = 'id') => {
  const r = idSchema.safeParse(req.params[param]);
  if (!r.success) throw new HttpError(400, 'Invalid id');
  return r.data;
};
