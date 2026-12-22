/**
 * Environment settings without the empty ones. Compose files and .env files pass "NAME=" for a value
 * nobody set, and an empty string read as a number is 0: an empty price would have meant "free".
 */
export function setVariables(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ''));
}
