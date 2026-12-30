export async function listUsers(client: { query: (sql: string) => unknown }) {
  return client.query("SELECT * FROM users");
}

export async function deleteOrder(sql: (strings: TemplateStringsArray, ...values: unknown[]) => unknown, id: string) {
  return sql`DELETE FROM orders WHERE id = ${id}`;
}

export async function dynamicTable(db: { query: (sql: string) => unknown }, table: string) {
  return db.query(`SELECT * FROM ${table}`);
}
