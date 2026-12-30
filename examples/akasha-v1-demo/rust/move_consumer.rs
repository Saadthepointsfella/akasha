use crate::legacy_service::AuditService;
pub fn audit_checkout() -> String { AuditService.record("checkout") }
