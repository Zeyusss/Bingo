// Never send the password hash to a client.
export const omitPassword = <T extends { password?: unknown }>(account: T) => {
  const { password: _password, ...rest } = account;
  return rest;
};
