class AuditService:
    def record(self, message: str) -> str:
        return f"audit:{message}"
