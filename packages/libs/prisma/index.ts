import { PrismaClient } from "@prisma/client";
import { isDeletedWriterGuard } from "./is-deleted-writer-guard";

declare global {
  namespace globalThis {
    var prismadb: PrismaClient | undefined;
  }
}

const runtimeDatasources = { db: { url: process.env.DATABASE_URL } };

const client = new PrismaClient({ datasources: runtimeDatasources as any });

// The write-side half of the optional-isDeleted class: a create on `products` or `shops` that
// does not name the column is refused instead of being left to `@default(false)`, which only
// this client applies (see is-deleted-writer-guard.ts). Cast back to `PrismaClient` so nothing
// outside this file has to know the guard exists to use the client.
const prisma = client.$extends(isDeletedWriterGuard) as unknown as PrismaClient;

if (process.env.NODE_ENV !== "production") global.prismadb = prisma;

export default prisma;
