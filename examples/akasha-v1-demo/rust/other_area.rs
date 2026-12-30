pub mod legacy_service { pub struct AuditService; }
use crate::other_area::legacy_service::AuditService;
pub fn unrelated() -> AuditService { AuditService }
