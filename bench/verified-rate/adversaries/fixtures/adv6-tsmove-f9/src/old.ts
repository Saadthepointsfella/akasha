const { origin, pathname } = new URL("https://api.example.com/v1");

export function X(): string {
  return `${origin}/users`;
}

export function Y(): string {
  return pathname;
}
