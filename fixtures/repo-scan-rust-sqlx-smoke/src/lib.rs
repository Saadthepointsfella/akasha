pub struct User {
    pub id: i64,
    pub email: String,
}

pub fn accepted_queries(user_id: i64) {
    let _ = sqlx::query("SELECT * FROM users");
    let _ = sqlx::query(
        r#"
        -- leading comment should not hide the target
        SELECT
            id as "id!",
            email as "email?"
        FROM users u
        "#,
    );
    let _ = sqlx::query(
        r#"
        /* block comment */
        SELECT
            u.id,
            p.display_name
        FROM public.users AS u
        JOIN public.profiles AS p ON p.user_id = u.id
        "#,
    );
    let _ = sqlx::query(r#"SELECT * FROM "users" AS u"#);
    let _ = sqlx::query(r#"SELECT * FROM "public"."profiles" p"#);
    let _ = sqlx::query!("INSERT INTO users (id) VALUES ($1)", user_id);
    let _ = sqlx::query_as!(User, "SELECT * FROM users");
    let _ = sqlx::query_scalar!("SELECT id FROM users");
    let _ = sqlx::query_file!("queries/select_users.sql");
}

pub fn unknown_queries(table_name: &str) {
    let dynamic_sql = "SELECT * FROM users";
    let _ = sqlx::query(dynamic_sql);
    let _ = sqlx::query(&format!("SELECT * FROM {}", table_name));
    let _ = sqlx::query("SELECT * FROM missing_table");
    let _ = sqlx::query("WITH active_users AS (SELECT * FROM users) SELECT * FROM active_users");
    let _ = sqlx::query("SELECT * FROM (SELECT * FROM users) u");
    let _ = sqlx::query_file!("queries/missing.sql");
    let _ = sqlx::query_file!("../outside.sql");
}
