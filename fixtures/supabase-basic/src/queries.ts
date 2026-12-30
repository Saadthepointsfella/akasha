import { supabase } from "./client";

const tableName = "users";
const fnName = "get_user";
const other = {
  from(name: string) {
    return name;
  },
};

export async function loadUsers() {
  return supabase.from("users").select();
}

export async function createOrder(payload: unknown) {
  return supabase.from("orders").insert(payload);
}

export async function readAuditLogs() {
  return supabase.schema("audit").from("logs").select();
}

export async function loadUserViaRpc() {
  return supabase.rpc("get_user");
}

export async function avatarBucket() {
  return supabase.storage.from("avatars");
}

export async function dynamicTable() {
  return supabase.from(tableName);
}

export async function dynamicRpc() {
  return supabase.rpc(fnName);
}

export async function unknownReceiver() {
  return other.from("users");
}

export async function unsupportedTableCall() {
  return supabase.table("users");
}
