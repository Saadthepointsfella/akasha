from sqlalchemy import Table, select, text
from sqlalchemy.orm import Session

from .models import Order, User


def alias_select(session: Session):
    UserModel = User
    return session.query(UserModel).filter(UserModel.email != None).all()


def raw_text(session: Session):
    return session.execute(text("select * from orders"))


def dynamic_model(session: Session, model):
    return session.query(model).all()


def reflection_table(metadata):
    return Table("runtime_table", metadata, autoload_with=True)


def nested_subquery(session: Session):
    subq = select(User.id).subquery()
    return session.execute(select(Order).where(Order.user_id.in_(subq)))
