use diesel::prelude::*;

pub mod schema;

use crate::schema::{posts, users};

pub fn list_users(conn: &mut PgConnection) -> QueryResult<Vec<(i32, String)>> {
    users::table
        .filter(users::email.eq("a@example.com"))
        .select((users::id, users::email))
        .load(conn)
}

pub fn create_user(conn: &mut PgConnection, email: &str) -> QueryResult<usize> {
    diesel::insert_into(users::table)
        .values(users::email.eq(email))
        .execute(conn)
}

pub fn rename_post(conn: &mut PgConnection, post_id: i32, title: &str) -> QueryResult<usize> {
    diesel::update(posts::table.find(post_id))
        .set(posts::title.eq(title))
        .execute(conn)
}

pub fn delete_post(conn: &mut PgConnection, post_id: i32) -> QueryResult<usize> {
    diesel::delete(posts::table.find(post_id)).execute(conn)
}

// Raw SQL via diesel::sql_query has no static table! target -> unsupported query shape -> unknown.
pub fn raw_count(conn: &mut PgConnection) -> QueryResult<usize> {
    diesel::sql_query("SELECT COUNT(*) FROM something_dynamic").execute(conn)
}
