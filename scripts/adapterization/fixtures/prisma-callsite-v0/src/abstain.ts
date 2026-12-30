import { prisma } from "./db";

// Dynamic / computed model accessor: abstain (cannot resolve a literal model).
export function dyn(modelName) {
  return prisma[modelName].findMany();
}

// Unresolved receiver: `client` is not a proven Prisma client.
export function viaUnknownClient(client) {
  return client.user.findMany();
}

// Raw Prisma SQL: not a model access.
export function raw() {
  return prisma.$queryRaw`SELECT * FROM "User"`;
}

// Unknown operation: resolved receiver + known model, but the method is not a Prisma operation.
export function weird() {
  return prisma.user.frobnicate();
}
