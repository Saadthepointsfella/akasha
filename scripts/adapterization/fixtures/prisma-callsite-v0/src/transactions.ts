import { prisma } from "./db";

// Receiver class C: transaction callback. tx is a transaction client ONLY inside the body.
export async function txUpdate() {
  return prisma.$transaction(async (tx) => {
    await tx.envelope.update({ where: { id: 1 }, data: { title: "x" } });
    return tx.user.findUnique({ where: { id: 1 } });
  });
}

// Array transaction form: the inner calls are ORDINARY prisma.<model> calls, emitted normally.
export async function arrayTx() {
  return prisma.$transaction([
    prisma.user.findMany(),
    prisma.documentMeta.create({ data: { subject: "s" } }),
  ]);
}

// tx must NOT leak outside the callback: this `tx` is an unrelated parameter, not a Prisma client.
export function notATx(tx: { user: { findMany: () => unknown } }) {
  return tx.user.findMany();
}
