import { prisma } from "./db";

// Receiver class D: simple local alias of a resolved Prisma client.
const db = prisma;

export function delUser(id: number) {
  return db.user.delete({ where: { id } })
}
