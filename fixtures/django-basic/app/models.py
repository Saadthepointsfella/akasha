from django.db import models


class ActiveUserManager(models.Manager):
    def active(self):
        return self.filter(is_active=True)


class Timestamped(models.Model):
    created_at = models.DateTimeField(db_column="created_at_db")

    class Meta:
        abstract = True


class User(Timestamped):
    people = models.Manager()
    active = ActiveUserManager()

    email = models.EmailField(db_column="email_address", unique=True)
    display_name = models.CharField(max_length=255)
    is_active = models.BooleanField(default=True)

    class Meta:
        db_table = "app_users"


class Order(models.Model):
    user = models.ForeignKey(User, on_delete=models.CASCADE, db_column="user_id")
    total = models.IntegerField()

    class Meta:
        db_table = "orders"


class AuditLog(models.Model):
    action = models.CharField(max_length=255)

    class Meta:
        db_table = "audit_logs"
        managed = False


class ConventionThing(models.Model):
    label = models.CharField(max_length=255)


class UserProxy(User):
    class Meta:
        proxy = True
