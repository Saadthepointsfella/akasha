const client = {
  query(_sql: string) {
    return null;
  }
};

client.query("SELECT * FROM users");
client.query(`SELECT * FROM ${tableName}`);

