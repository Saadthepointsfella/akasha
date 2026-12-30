CREATE TABLE users (
  id integer primary key,
  email text
);

CREATE TABLE profiles (
  id integer primary key,
  user_id integer references users(id),
  display_name text
);
