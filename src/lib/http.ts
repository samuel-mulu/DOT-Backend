import type { ErrorRequestHandler, Request } from 'express';
import { z } from 'zod';
import { Prisma } from '../generated/prisma/client';

export class HttpError extends Error {
  constructor(public status: number, message: string, public fields?: Record<string, string>) {
    super(message);
  }
}

export const notFound = (what: string) => new HttpError(404, `${what} was not found`);

export function body<T extends z.ZodType>(schema: T, req: Request): z.output<T> {
  return schema.parse(req.body ?? {});
}

export function idParam(req: Request): string {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) throw new HttpError(404, 'Not found');
  return id.data;
}

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof z.ZodError) {
    const fields: Record<string, string> = {};
    for (const issue of err.issues) fields[issue.path.join('.')] ??= issue.message;
    res.status(400).json({ message: 'Please check the highlighted fields', fields });
  } else if (err instanceof HttpError) {
    res.status(err.status).json({ message: err.message, fields: err.fields });
  } else if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    res.status(409).json({ message: 'This name or number is already used' });
  } else if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
    res.status(400).json({ message: 'A selected item does not exist' });
  } else if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
    res.status(404).json({ message: 'This item was not found' });
  } else if (typeof err?.status === 'number' && err.status >= 400 && err.status < 500) {
    res.status(err.status).json({ message: 'The request could not be read' });
  } else {
    console.error(err);
    res.status(500).json({ message: 'Something went wrong. Please try again.' });
  }
};
