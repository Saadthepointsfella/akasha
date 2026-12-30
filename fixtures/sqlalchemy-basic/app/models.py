from sqlalchemy import Column, ForeignKey, Integer, String
from sqlalchemy.orm import DeclarativeBase, Mapped, declarative_base, mapped_column, registry, relationship


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "app_users"

    id: Mapped[str] = mapped_column("user_id", String, primary_key=True)
    email: Mapped[str] = mapped_column(String, unique=True)
    orders: Mapped[list["Order"]] = relationship(back_populates="user")


class Order(Base):
    __tablename__ = "orders"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("app_users.id"))
    total: Mapped[int] = mapped_column(Integer)
    user: Mapped["User"] = relationship(back_populates="orders")


class AuditLog(Base):
    __tablename__ = "audit_logs"

    id = Column("audit_id", String, primary_key=True)
    action = Column("action_name", String)


class ReflectedThing(Base):
    __table__ = "runtime_reflected_table"


LegacyBase = declarative_base()


class LegacyUser(LegacyBase):
    __tablename__ = "legacy_users"

    id = Column(String, primary_key=True)
    email = Column(String)


mapper_registry = registry()


@mapper_registry.mapped
class DecoratorUser:
    __tablename__ = "decorator_users"

    id = Column(String, primary_key=True)
