from .models import Order


def filter_orders():
    return Order.objects.filter(total__gt=0).first()


def create_order(user):
    order = Order(user=user, total=100)
    order.save()
    return order


def unknown_save_origin(order):
    order.save()


def update_orders():
    return Order.objects.filter(total__lt=10).update(total=10)


def delete_orders():
    return Order.objects.filter(total=0).delete()


def bulk_create_orders(user):
    return Order.objects.bulk_create([Order(user=user, total=1)])


def get_or_create_order(user):
    return Order.objects.get_or_create(user=user, total=1)


def update_or_create_order(user):
    return Order.objects.update_or_create(user=user, defaults={"total": 2})
