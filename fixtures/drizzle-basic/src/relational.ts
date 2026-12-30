import { db } from "./db";

export async function relationalUsers() {
  return db.query.users.findMany();
}

export async function relationalFirstOrder() {
  return db.query.orders.findFirst();
}

export async function relationalMissing() {
  return db.query.unknownThing.findMany();
}
