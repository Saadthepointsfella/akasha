export interface Api { oldName(): number }
export const api: Api = { oldName() { return 1; } };
