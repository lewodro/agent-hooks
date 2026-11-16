/** Canonical JSON encoding that preserves unsigned bigint values as decimal tags. */
export function encodeLosslessJson(value: unknown): string {
  const encoded = JSON.stringify(canonicalize(value));
  if (encoded === undefined) throw new TypeError("value cannot be represented as JSON");
  return encoded;
}

/** Decode the tagged bigint representation produced by encodeLosslessJson. */
export function decodeLosslessJson<T>(value: unknown): T {
  const parsed = typeof value === "string" ? JSON.parse(value) as unknown : value;
  return JSON.parse(JSON.stringify(parsed), (_key, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const fields = Object.entries(item);
    if (fields.length !== 1 || fields[0]?.[0] !== "$agentHooksBigInt") return item;
    const digits = fields[0][1];
    if (typeof digits !== "string" || !/^(0|[1-9]\d*)$/.test(digits)) throw new Error("stored payload contains an invalid bigint");
    return BigInt(digits);
  }) as T;
}

function canonicalize(value: unknown): unknown {
  if (typeof value === "bigint") {
    if (value < 0n) throw new RangeError("lossless JSON only supports unsigned bigint values");
    return { $agentHooksBigInt: value.toString() };
  }
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => [key, canonicalize(item)]));
  }
  return value;
}
