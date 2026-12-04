// Never send the password hash to a client.
//
// The account is any object, not only one that carries a password: most call
// sites pass a Prisma select that deliberately leaves the hash out, and the
// stricter constraint rejected exactly those, which is backwards.
export const omitPassword = <T extends object>(account: T) => {
  const { password: _password, ...rest } = account as T & { password?: unknown };
  return rest;
};
