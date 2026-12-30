from django.apps import apps
from django.db import connection
from django.db.models.expressions import RawSQL

from .models import User


def list_users():
    return User.objects.all()


def filter_users():
    return User.objects.filter(is_active=True)


def get_user(user_id):
    return User.objects.get(id=user_id)


def first_user():
    return User.objects.first()


def last_user():
    return User.objects.last()


def count_users():
    return User.objects.count()


def users_exist():
    return User.objects.exists()


def create_user(email):
    return User.objects.create(email=email, display_name="Fixture User")


def custom_manager_read():
    return User.people.filter(is_active=True)


def custom_manager_method():
    return User.active.active()


def raw_user_sql():
    return User.objects.raw("select * from app_users")


def raw_sql_expression():
    return RawSQL("select id from app_users", [])


def cursor_sql():
    with connection.cursor() as cursor:
        cursor.execute("select * from app_users")


def literal_apps_get_model():
    model = apps.get_model("app", "User")
    return model.objects.all()


def dynamic_apps_get_model(app_label, model_name):
    model = apps.get_model(app_label, model_name)
    return model.objects.all()
