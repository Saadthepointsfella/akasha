from sqlalchemy import delete, insert, update
from sqlalchemy.orm import Session

from .models import Order


def create_order(session: Session, user_id: str, total: int):
    order = Order(user_id=user_id, total=total)
    session.add(order)
    return order


def create_many(session: Session, user_id: str):
    session.add_all([Order(user_id=user_id, total=1)])


def insert_order(session: Session, user_id: str, total: int):
    return session.execute(insert(Order).values(user_id=user_id, total=total))


def update_order(session: Session, order_id: str):
    return session.execute(update(Order).where(Order.id == order_id).values(total=100))


def delete_order(session: Session, order_id: str):
    return session.execute(delete(Order).where(Order.id == order_id))
