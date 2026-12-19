export function safeStackName(name: string) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name);
}
