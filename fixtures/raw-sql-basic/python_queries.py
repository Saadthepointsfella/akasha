def list_users(cursor):
    return cursor.execute("SELECT * FROM users")


def insert_audit(cursor):
    return cursor.execute("INSERT INTO audit_logs (action) VALUES ('login')")


def update_order(cursor):
    return cursor.execute("UPDATE orders SET status = 'paid' WHERE id = 1")


def delete_order(cursor):
    return cursor.execute("DELETE FROM orders WHERE id = 1")


def dynamic_table(cursor, table_name):
    return cursor.execute(f"SELECT * FROM {table_name}")


def session_text(session, text):
    return session.execute(text("UPDATE orders SET status = 'review' WHERE id = 2"))
