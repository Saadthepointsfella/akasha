use sea_orm::{EntityTrait, DatabaseConnection};

use crate::entities::post;
use crate::entities::user;
use crate::entities::user::Entity as UserEntity;

pub async fn read_users(db: &DatabaseConnection) -> Result<Vec<user::Model>, sea_orm::DbErr> {
    UserEntity::find().all(db).await
}

pub async fn read_user_by_id(db: &DatabaseConnection, id: i32) -> Result<Option<user::Model>, sea_orm::DbErr> {
    user::Entity::find_by_id(id).one(db).await
}

pub async fn create_post(db: &DatabaseConnection, model: post::ActiveModel) -> Result<post::Model, sea_orm::DbErr> {
    post::Entity::insert(model).exec_with_returning(db).await
}

pub async fn update_post(db: &DatabaseConnection, model: post::ActiveModel) -> Result<post::Model, sea_orm::DbErr> {
    post::Entity::update(model).exec(db).await
}

pub async fn delete_post(db: &DatabaseConnection, id: i32) -> Result<u64, sea_orm::DbErr> {
    let res = post::Entity::delete_by_id(id).exec(db).await?;
    Ok(res.rows_affected)
}

// Crate-qualified module path entity: crate::entities::user::Entity -> users (read).
pub async fn read_users_crate_qualified(db: &DatabaseConnection) -> Result<Vec<user::Model>, sea_orm::DbErr> {
    crate::entities::user::Entity::find().all(db).await
}

// Cross-file re-export alias declared in entities/mod.rs: UsersEntity -> users (read).
pub async fn read_users_reexport_alias(db: &DatabaseConnection) -> Result<Vec<user::Model>, sea_orm::DbErr> {
    crate::entities::UsersEntity::find().all(db).await
}

// Unresolved entity (not a discovered DeriveEntityModel) -> unknown.
pub async fn read_unknown(db: &DatabaseConnection) -> Result<u64, sea_orm::DbErr> {
    let res = MysteryEntity::find().all(db).await?;
    Ok(res.len() as u64)
}
