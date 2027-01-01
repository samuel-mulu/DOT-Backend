import type { Prisma } from '../generated/prisma/client';
import type { Tx } from './db';

type Entry = { userId: string | null; action: string; entity: string; entityId: string; label?: string; before?: unknown; after?: unknown };

const json = (value: unknown) =>
  value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue);

// Call this inside the same transaction as the change. Never pass passwords or tokens.
export async function audit(tx: Tx, { before, after, ...entry }: Entry) {
  await tx.auditLog.create({ data: { ...entry, before: json(before), after: json(after) } });
}
