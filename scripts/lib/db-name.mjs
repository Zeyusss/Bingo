// The database a script is about to write to, by name. Not the URL: it carries
// the password, and the point of printing this is a look before --apply.
export const databaseName = async (prisma) => {
  try {
    const stats = await prisma.$runCommandRaw({ dbStats: 1 });
    return stats?.db ?? "unknown";
  } catch {
    return "unknown";
  }
};
