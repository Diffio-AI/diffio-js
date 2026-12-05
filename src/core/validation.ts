/** Rejects null, undefined, primitives and arrays with a TypeError. */
export function assertPlainObject(value: unknown, name = "params"): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** Rejects non-strings and empty/whitespace-only strings with a TypeError. */
export function assertNonEmptyString(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${name} is required`);
  }
}

/** Rejects non-objects or maps with non-string values with a TypeError. */
export function assertStringRecord(value: unknown, name: string): asserts value is Record<string, string> {
  assertPlainObject(value, name);
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      throw new TypeError(`${name}.${key} must be a string`);
    }
  }
}

/** Rejects values not contained in an allowed literal set with a TypeError. */
export function assertEnumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  name: string
): asserts value is T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new TypeError(`${name} must be one of: ${allowed.join(", ")}`);
  }
}
