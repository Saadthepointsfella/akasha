import { api } from "./api";
type Key = `old${"Name"}`;
const key = ("old" + "Name") as Key;
export const a = api[key]();
export const b = api["newName"]();
