export interface User { id: number; email: string; }
export function authenticate(email: string): User {
  const user: User = { id: 1, email };
  return validate(user);
}
function validate(user: User): User {
  if (!user.email) throw new Error("no email");
  return user;
}
