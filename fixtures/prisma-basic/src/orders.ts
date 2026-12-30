import { prisma } from "./db";

const db = prisma;

export async function createOrder(userId: string, total: number) {
  return db.order.create({
    data: { userId, total },
  });
}

export async function updateOrder(id: string) {
  return prisma.order.update({
    where: { id },
    data: { total: 100 },
  });
}

export async function deleteOrder(id: string) {
  return prisma.order.delete({
    where: { id },
  });
}

export async function dynamicRead(modelName: string) {
  return prisma[modelName].findMany();
}
