import { FunctionFragment, Interface, ZeroAddress, getBytes, hexlify, type ParamType } from "ethers";
import { fastLowerAddress } from "./address-fast.js";

/** Public declaration names cannot address common compiler snapshots. Internal
 * capture allocation deliberately does not use this public-input validator. */
export function assertPublicRuntimeCaptureName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(name) || name.startsWith("frame") || name.startsWith("guard") ||
      ["__proto__", "constructor", "prototype", "amountIn", "settlementDebt"].includes(name))
    throw new Error("reserved or invalid public runtime capture name");
}

export type RuntimeCallReference = { readonly runtime: string };
function reference(value: unknown): value is RuntimeCallReference {
  return value !== null && typeof value === "object" && Object.hasOwn(value, "runtime");
}
function isDynamic(type: ParamType): boolean {
  if (type.baseType === "array") return type.arrayLength === -1 || isDynamic(type.arrayChildren!);
  if (type.baseType === "tuple") return type.components!.some(isDynamic);
  return type.type === "bytes" || type.type === "string";
}
function staticSize(type: ParamType): number {
  if (isDynamic(type)) return 32;
  if (type.baseType === "array") return type.arrayLength! * staticSize(type.arrayChildren!);
  if (type.baseType === "tuple") return type.components!.reduce((n, child) => n + staticSize(child), 0);
  return 32;
}
function tupleValues(type: ParamType, value: any): readonly any[] {
  if (Array.isArray(value)) {
    if (value.length !== type.components!.length) throw new Error("declared tuple arity");
    return value;
  }
  if (!value || typeof value !== "object" || type.components!.some(c => !c.name || !Object.hasOwn(value, c.name)) ||
      Object.keys(value).length !== type.components!.length) throw new Error("declared tuple fields");
  return type.components!.map(c => value[c.name]);
}
function scalar(type: ParamType, checkedIntegers: boolean): boolean {
  // Width metadata is available only to a consumer that emits runtime checks.
  // Unchecked consumers (including callback layout probes) keep the old surface.
  return type.type === "uint256" || type.type === "int256" || type.type === "bytes32" ||
    checkedIntegers && (/^(?:u?int)[0-9]+$/.test(type.type) || type.type === "bool");
}

type FastParamKind =
  | { readonly kind: "address" }
  | { readonly kind: "bool" }
  | { readonly kind: "uint"; readonly bits: number; readonly max: bigint }
  | { readonly kind: "int"; readonly bits: number; readonly min: bigint; readonly max: bigint }
  | { readonly kind: "fixedBytes"; readonly byteLen: number }
  | { readonly kind: "bytes" };

export interface CompiledCallSignature {
  readonly abi: Interface;
  readonly fn: FunctionFragment;
  readonly selector: string;
  readonly fastParams: readonly FastParamKind[] | null;
}

const MAX_SIGNATURE_CACHE = 4096;
const callSignatureCache = new Map<string, CompiledCallSignature>();

function classifyFastParams(inputs: readonly ParamType[]): readonly FastParamKind[] | null {
  const out: FastParamKind[] = [];
  for (const param of inputs) {
    if (param.type === "address") {
      out.push({ kind: "address" });
    } else if (param.type === "bool") {
      out.push({ kind: "bool" });
    } else if (param.type === "bytes") {
      out.push({ kind: "bytes" });
    } else if (/^uint([0-9]+)$/.test(param.type)) {
      const bits = Number(param.type.slice(4));
      if (bits < 8 || bits > 256 || bits % 8 !== 0) return null;
      out.push({ kind: "uint", bits, max: (1n << BigInt(bits)) - 1n });
    } else if (/^int([0-9]+)$/.test(param.type)) {
      const bits = Number(param.type.slice(3));
      if (bits < 8 || bits > 256 || bits % 8 !== 0) return null;
      const half = 1n << BigInt(bits - 1);
      out.push({ kind: "int", bits, min: -half, max: half - 1n });
    } else if (/^bytes([0-9]+)$/.test(param.type)) {
      const byteLen = Number(param.type.slice(5));
      if (byteLen < 1 || byteLen > 32) return null;
      out.push({ kind: "fixedBytes", byteLen });
    } else {
      return null;
    }
  }
  return out;
}

/** Parse and cache one single-function ABI signature. Shared by declarative
 * call encoding, execution lowering and callback frame validation. */
export function compiledCallSignature(signature: string): CompiledCallSignature {
  const cached = callSignatureCache.get(signature);
  if (cached !== undefined) return cached;
  const abi = new Interface([signature]);
  const functions = abi.fragments.filter(f => f.type === "function");
  if (functions.length !== 1) throw new Error("declared call requires one function");
  const fn = abi.getFunction(functions[0]!.format("sighash"))!;
  const compiled: CompiledCallSignature = {
    abi,
    fn,
    selector: fn.selector.toLowerCase(),
    fastParams: classifyFastParams(fn.inputs),
  };
  if (callSignatureCache.size >= MAX_SIGNATURE_CACHE) callSignatureCache.clear();
  callSignatureCache.set(signature, compiled);
  return compiled;
}

const ZERO_WORD_HEX = "0".repeat(64);
const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const INT_STR_RE = /^-?(?:0|[1-9][0-9]*)$/;
const HEX_INT_RE = /^-?0x[0-9a-fA-F]+$/;

function parseFastBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === "string") {
    if (INT_STR_RE.test(value)) return BigInt(value);
    if (HEX_INT_RE.test(value)) {
      return value.startsWith("-") ? -BigInt(value.slice(1)) : BigInt(value);
    }
  }
  return null;
}

function encodeUint256WordHex(n: bigint): string {
  return n.toString(16).padStart(64, "0");
}

function tryEncodeFastCall(
  compiled: CompiledCallSignature,
  args: readonly unknown[],
  checkedIntegers: boolean,
): { readonly data: string; readonly patches: readonly { offset: number; reference: string; signed?: true; bits?: number }[] } | null {
  const fastParams = compiled.fastParams;
  if (fastParams === null) return null;
  const headWords: string[] = new Array(fastParams.length);
  const dynamicEntries: { readonly index: number; readonly hex: string; readonly byteLen: number }[] = [];
  const patches: { offset: number; reference: string; signed?: true; bits?: number }[] = [];

  for (let i = 0; i < fastParams.length; i++) {
    const param = fastParams[i]!;
    const value = args[i];
    if (reference(value)) {
      const type = compiled.fn.inputs[i]!;
      if (Object.keys(value).length !== 1 || typeof value.runtime !== "string" || !scalar(type, checkedIntegers)) {
        throw new Error("runtime ABI references require uint256 or bytes32 leaves (full-width int256 also supported)");
      }
      headWords[i] = ZERO_WORD_HEX;
      const bits = param.kind === "bool" ? 1 : param.kind === "uint" || param.kind === "int" ? param.bits : 256;
      patches.push(Object.freeze({
        offset: 4 + i * 32,
        reference: value.runtime,
        ...(param.kind === "int" ? { signed: true as const } : {}),
        ...(bits < 256 ? { bits } : {}),
      }));
      continue;
    }
    switch (param.kind) {
      case "address": {
        if (typeof value !== "string") return null;
        const lower = fastLowerAddress(value);
        headWords[i] = `000000000000000000000000${lower.slice(2)}`;
        break;
      }
      case "bool": {
        let boolVal: boolean;
        if (typeof value === "boolean") {
          boolVal = value;
        } else if (typeof value === "bigint") {
          if (value !== 0n && value !== 1n) throw new Error("declared bool value out of range");
          boolVal = value === 1n;
        } else {
          return null;
        }
        headWords[i] = boolVal
          ? "0000000000000000000000000000000000000000000000000000000000000001"
          : ZERO_WORD_HEX;
        break;
      }
      case "uint": {
        const n = parseFastBigInt(value);
        if (n === null || n < 0n || n > param.max) return null;
        headWords[i] = encodeUint256WordHex(n);
        break;
      }
      case "int": {
        const n = parseFastBigInt(value);
        if (n === null || n < param.min || n > param.max) return null;
        headWords[i] = encodeUint256WordHex(n < 0n ? BigInt.asUintN(256, n) : n);
        break;
      }
      case "fixedBytes": {
        if (typeof value !== "string" || value.length !== 2 + param.byteLen * 2 || !HEX_BYTES_RE.test(value)) {
          return null;
        }
        headWords[i] = value.slice(2).toLowerCase().padEnd(64, "0");
        break;
      }
      case "bytes": {
        let hexBody: string;
        if (typeof value === "string") {
          if (!HEX_BYTES_RE.test(value)) return null;
          hexBody = value.slice(2).toLowerCase();
        } else if (value instanceof Uint8Array) {
          hexBody = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("hex");
        } else {
          return null;
        }
        dynamicEntries.push({ index: i, hex: hexBody, byteLen: hexBody.length / 2 });
        headWords[i] = ZERO_WORD_HEX;
        break;
      }
    }
  }

  let data = compiled.selector;
  if (dynamicEntries.length === 0) {
    for (let i = 0; i < headWords.length; i++) data += headWords[i]!;
  } else {
    let tailOffset = fastParams.length * 32;
    const tailChunks: string[] = [];
    for (const entry of dynamicEntries) {
      headWords[entry.index] = encodeUint256WordHex(BigInt(tailOffset));
      const paddedByteLen = Math.ceil(entry.byteLen / 32) * 32;
      tailChunks.push(encodeUint256WordHex(BigInt(entry.byteLen)));
      if (paddedByteLen > 0) {
        tailChunks.push(entry.hex.padEnd(paddedByteLen * 2, "0"));
      }
      tailOffset += 32 + paddedByteLen;
    }
    for (let i = 0; i < headWords.length; i++) data += headWords[i]!;
    for (let i = 0; i < tailChunks.length; i++) data += tailChunks[i]!;
  }
  return Object.freeze({ data, patches: Object.freeze(patches) });
}

/** ABI layout is derived from the ABI encoder's canonical head/tail offsets.
 * Array lengths and dynamic bytes are known when compiling; only fixed-size
 * scalar leaves may be replaced at transaction time. Never patch offset words. */
export function encodeDeclarativeCall(
  signature: string,
  args: readonly unknown[],
  options: { readonly checkedIntegers?: true } = {},
): { readonly data: string; readonly patches: readonly { offset: number; reference: string; signed?: true; bits?: number }[] } {
  const compiled = compiledCallSignature(signature);
  const { abi, fn } = compiled;
  if (!Array.isArray(args) || args.length !== fn.inputs.length) throw new Error("declared call arguments");
  const fast = tryEncodeFastCall(compiled, args, options.checkedIntegers === true);
  if (fast !== null) return fast;
  function placeholder(type: ParamType, value: any): any {
    if (reference(value)) {
      if (Object.keys(value).length !== 1 || typeof value.runtime !== "string" || !scalar(type, options.checkedIntegers === true))
        throw new Error("runtime ABI references require uint256 or bytes32 leaves (full-width int256 also supported)");
      if (type.type === "address") return ZeroAddress;
      if (type.type === "bool") return false;
      if (type.type.startsWith("bytes")) return `0x${"00".repeat(Number(type.type.slice(5)))}`;
      return 0n;
    }
    if (type.baseType === "array") {
      if (!Array.isArray(value) || type.arrayLength !== -1 && value.length !== type.arrayLength)
        throw new Error("declared array length");
      return value.map(v => placeholder(type.arrayChildren!, v));
    }
    if (type.baseType === "tuple") return tupleValues(type, value).map((v, i) => placeholder(type.components![i]!, v));
    if (type.type === "bool" && typeof value === "bigint") {
      if (value !== 0n && value !== 1n) throw new Error("declared bool value out of range");
      return value === 1n;
    }
    return value;
  }
  const data = abi.encodeFunctionData(fn, args.map((v, i) => placeholder(fn.inputs[i]!, v)));
  const bytes = getBytes(data), patches: { offset: number; reference: string; signed?: true; bits?: number }[] = [];
  function offset(at: number): number {
    if (at < 4 || at + 32 > bytes.length) throw new Error("declared ABI offset bounds");
    const result = BigInt(hexlify(bytes.slice(at, at + 32)));
    if (result > BigInt(bytes.length)) throw new Error("declared ABI offset exceeds calldata");
    return Number(result);
  }
  function fields(types: readonly ParamType[], values: readonly any[], base: number): void {
    let cursor = base;
    types.forEach((type, i) => {
      walk(type, values[i], isDynamic(type) ? base + offset(cursor) : cursor);
      cursor += staticSize(type);
    });
  }
  function walk(type: ParamType, value: any, at: number): void {
    if (reference(value)) {
      if (at < 4 || at + 32 > bytes.length) throw new Error("declared ABI patch bounds");
      const bits = type.type === "bool" ? 1 : /^(?:u?int)[0-9]+$/.test(type.type) ? Number(type.type.match(/[0-9]+$/)![0]) : 256;
      patches.push({ offset: at, reference: value.runtime, ...(type.type.startsWith("int") ? { signed: true as const } : {}),
        ...(bits < 256 ? { bits } : {}) }); return;
    }
    if (type.baseType === "tuple") fields(type.components!, tupleValues(type, value), at);
    else if (type.baseType === "array") {
      const base = type.arrayLength === -1 ? at + 32 : at;
      if (type.arrayLength === -1 && offset(at) !== value.length) throw new Error("declared ABI array length mismatch");
      fields(value.map(() => type.arrayChildren!), value, base);
    }
  }
  fields(fn.inputs, args, 4);
  if (new Set(patches.map(p => p.offset)).size !== patches.length) throw new Error("duplicate ABI patch offset");
  return Object.freeze({ data, patches: Object.freeze(patches.map(p => Object.freeze(p))) });
}
