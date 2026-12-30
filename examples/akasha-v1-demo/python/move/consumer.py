from .legacy_service import AuditService

audit = AuditService()
audit_result = audit.record("checkout")
