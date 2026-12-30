pub mod post;
pub mod user;

// Re-export alias (cross-file): query files can use `UsersEntity` and it must resolve to `user`.
pub use user::Entity as UsersEntity;
