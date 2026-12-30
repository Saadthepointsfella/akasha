import { sql } from "drizzle-orm";
import { db } from "./db";
import { orders, users } from "./schema";

export async function nestedInsertSelect() {
  return db.insert(orders).select((qb: any) => qb.select().from(users));
}

export async function cteExample() {
  const sq = db.$with("sq").as(db.select({ id: users.id }).from(users));
  return db.with(sq).select().from(sq);
}

export async function executeRaw() {
  return db.execute(sql`select * from orders`);
}
