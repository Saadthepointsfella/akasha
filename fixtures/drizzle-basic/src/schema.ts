import { integer, pgSchema, pgTable, pgTableCreator, text } from "drizzle-orm/pg-core";

export const users = pgTable("app_users", {
  id: text("id").primaryKey(),
  email: text("email"),
});

export const createTable = pgTableCreator((name) => `app_${name}`);

export const projects = createTable("projects", {
  id: text("id").primaryKey(),
  name: text("name"),
});

export const adminSchema = pgSchema("admin");

export const auditLogs = adminSchema.table("audit_logs", {
  id: text("id").primaryKey(),
  action: text("action"),
});

export const orders = pgTable("orders", {
  id: text("id").primaryKey(),
  userId: text("user_id"),
  total: integer("total"),
});
