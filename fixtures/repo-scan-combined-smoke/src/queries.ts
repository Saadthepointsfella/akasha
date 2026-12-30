const client = {
  query(_sql: string) {
    return null;
  }
};

export async function rawUsers() {
  return client.query("SELECT * FROM users");
}

export async function supabaseUsers(supabase: any) {
  return supabase.from("users").select("*");
}
