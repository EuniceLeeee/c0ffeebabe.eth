import { createHash } from "node:crypto";

export type CanonicalScalar = null | boolean | string | number | bigint;

export type CanonicalValue =
  | CanonicalScalar
  | readonly CanonicalValue[]
  | { readonly [key: string]: CanonicalValue };

const frozenJsonCache = new WeakMap<object, { json: string; sha256?: string }>();

/**
 * Hash a protocol-owned semantic projection without depending on object key
 * insertion order. Unsupported values fail closed instead of being silently
 * dropped by JSON.stringify.
 */
export function hashCanonical(value: CanonicalValue): string {
  if (value !== null && typeof value === "object") {
    const cached = frozenJsonCache.get(value);
    if (cached !== undefined) {
      return (cached.sha256 ??= createHash("sha256").update(cached.json).digest("hex"));
    }
  }
  const parts: string[] = [];
  const deepFrozen = writeCanonicalJson(value, new Set<object>(), parts);
  const json = parts.join("");
  const digest = createHash("sha256").update(json).digest("hex");
  if (deepFrozen && value !== null && typeof value === "object") {
    frozenJsonCache.set(value, { json, sha256: digest });
  }
  return digest;
}

function writeCanonicalJson(
  value: unknown,
  seen: Set<object>,
  parts: string[],
): boolean {
  if (value === null) { parts.push('["null"]'); return true; }
  if (typeof value === "boolean") { parts.push(value ? '["boolean",true]' : '["boolean",false]'); return true; }
  if (typeof value === "string") { parts.push(`["string",${JSON.stringify(value)}]`); return true; }
  if (typeof value === "bigint") { parts.push(`["bigint",${JSON.stringify(value.toString())}]`); return true; }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("canonical value numbers must be finite");
    }
    parts.push(`["number",${JSON.stringify(Object.is(value, -0) ? "-0" : value.toString())}]`);
    return true;
  }
  if (typeof value !== "object") {
    throw new Error(`unsupported canonical value type: ${typeof value}`);
  }
  const cached = frozenJsonCache.get(value);
  if (cached !== undefined) {
    parts.push(cached.json);
    return true;
  }
  if (seen.has(value)) throw new Error("canonical value must not contain cycles");
  seen.add(value);
  const startIdx = Object.isFrozen(value) ? parts.length : -1;
  try {
    let allChildrenFrozen = startIdx !== -1;
    if (Array.isArray(value)) {
      assertDenseCanonicalArray(value);
      parts.push('["array",[');
      for (let i = 0; i < value.length; i++) {
        if (i > 0) parts.push(",");
        if (!writeCanonicalJson(value[i], seen, parts)) allChildrenFrozen = false;
      }
      parts.push("]]");
    } else {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new Error("canonical value objects must be plain records");
      }
      const record = value as Readonly<Record<string, unknown>>;
      const keys = assertCanonicalRecordKeys(record);
      parts.push('["object",[');
      for (let i = 0; i < keys.length; i++) {
        if (i > 0) parts.push(",");
        const k = keys[i]!;
        parts.push(`[${JSON.stringify(k)},`);
        if (!writeCanonicalJson(record[k], seen, parts)) allChildrenFrozen = false;
        parts.push("]");
      }
      parts.push("]]");
    }
    if (allChildrenFrozen) {
      frozenJsonCache.set(value, { json: parts.slice(startIdx).join("") });
    }
    return allChildrenFrozen;
  } finally {
    seen.delete(value);
  }
}

function assertDenseCanonicalArray(value: readonly unknown[]): void {
  const own = Reflect.ownKeys(value);
  if (own.length !== value.length + 1) {
    for (let index = 0; index < value.length; index++) {
      if (!Object.hasOwn(value, index)) {
        throw new Error("canonical value arrays must not be sparse");
      }
    }
    throw new Error("canonical value arrays must not have extra properties");
  }
  for (let i = 0; i < own.length; i++) {
    const key = own[i]!;
    if (typeof key !== "string") {
      throw new Error("canonical value arrays must not have extra properties");
    }
    if (key === "length") continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= value.length || String(idx) !== key) {
      throw new Error("canonical value arrays must not have extra properties");
    }
  }
}

function assertCanonicalRecordKeys(
  value: Readonly<Record<string, unknown>>,
): readonly string[] {
  const keys: string[] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") {
      throw new Error("canonical value objects must not have symbol keys");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      throw new Error(
        "canonical value object properties must be enumerable data fields",
      );
    }
    keys.push(key);
  }
  return keys.sort();
}
