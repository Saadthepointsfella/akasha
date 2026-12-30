import { api } from "./api";
const key = "oldName" as const;
export const a = api[key]();
export const b = api["newName"]();
