import { prisma } from "./db";

export async function listUsers() {
  return prisma.user.findMany();
}

export async function findUser(id: string) {
  return prisma.user.findUnique({ where: { id } });
}
