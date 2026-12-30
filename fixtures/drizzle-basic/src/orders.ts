import { db } from "./db";
import { orders } from "./schema";

export async function createOrder(userId: string, total: number) {
  return db.insert(orders).values({ userId, total });
}

export async function updateOrder(id: string) {
  return db.update(orders).set({ total: 100 });
}

export async function deleteOrder(id: string) {
  return db.delete(orders);
}
