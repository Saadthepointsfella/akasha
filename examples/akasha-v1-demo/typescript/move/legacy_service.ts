export class AuditService {
  record(message: string): string { return `audit:${message}`; }
}
