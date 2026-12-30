// Receiver class B: imported singleton from a local prisma module.
import { prisma } from "./db";

export async function getMeta(id: number) {
  // @@map: DocumentMeta accessor documentMeta -> table document_meta.
  return prisma.documentMeta.findFirst({ where: { id } });
}
