import { AuditService } from "./legacy_service";
export const audit = new AuditService();
export const auditResult = audit.record("checkout");
