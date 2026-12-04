// A wrong password has to cost the same whether or not the email has an
// account. Returning early on a missing account skips bcrypt entirely, and the
// gap is easy to measure from outside: ~9 ms for an address with no account
// against ~75 ms for a real one with the wrong password, averaged over five
// requests. That timing is an account-enumeration oracle that no response body
// needs to leak.
//
// Comparing against this hash makes the miss pay the same price. It is a bcrypt
// hash (cost 10, matching registration) of a random string that is not stored
// anywhere and is not a password for anything. Nothing ever matches it.
export const DUMMY_PASSWORD_HASH =
  "$2b$10$GPuyyDLjORpeSS/AaaawE.nTNdaytGBXQSro6ei5nXdw05yliEHsS";
