from .models import AuditLog, ConventionThing, Order, User


def alias_query():
    UserModel = User
    return UserModel.objects.filter(email__contains="@")


def dynamic_model(model_class):
    return model_class.objects.all()


def audit_read():
    return AuditLog.objects.all()


def convention_read():
    return ConventionThing.objects.all()


def queryset_extra():
    return Order.objects.extra(where=["total > 0"])


def unknown_manager_receiver(manager):
    return manager.filter(total=1)
