from sqlalchemy import select, text
from sqlalchemy.orm import Session

from .models import AuditLog, User


def list_users(session: Session):
    return session.query(User).all()


def select_users(session: Session):
    return session.execute(select(User))


def scalar_users(session: Session):
    return session.scalars(select(User)).all()


def get_user(session: Session, user_id: str):
    return session.get(User, user_id)


def read_audit_logs(session: Session):
    return session.execute(select(AuditLog))


def raw_sql(session: Session):
    return session.execute(text("select * from app_users"))


def dynamic_model(session: Session, model):
    return session.execute(select(model))
