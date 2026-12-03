/** A JSON object, the shared narrowing used at parsed-input boundaries. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
