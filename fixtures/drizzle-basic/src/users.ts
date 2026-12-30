import { count, sql } from "drizzle-orm";
import { db } from "./db";
import { auditLogs, projects, users } from "./schema";

export async function listUsers() {
  return db.select().from(users);
}

export async function countUsers() {
  return db.select({ count: count() }).from(users);
}

export async function readProjects() {
  const projectTable = projects;
  return db.select().from(projectTable);
}

export async function readAuditLogs() {
  return db.select().from(auditLogs);
}

export async function dynamicTable(table: unknown) {
  return db.select().from(table);
}

export async function rawSql() {
  return db.execute(sql`select * from users`);
}
