import { PrismaClient } from "@prisma/client";

// Receiver class A: direct construction.
const prisma = new PrismaClient();

export async function listUsers() {
  return prisma.user.findMany();
}

// Multiline / semicolon-free chain must classify correctly (create).
export async function createEnvelope(title: string) {
  return prisma
    .envelope
    .create({ data: { title } })
}
