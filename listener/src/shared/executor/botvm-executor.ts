import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const BOTVM_EXECUTE_SELECTOR = "0x09c5eabe";

export const DEFAULT_SEARCHER_OWNER = "0x1000000000000000000000000000000000000001";
export const DEFAULT_SEARCHER_EXECUTOR = "0x00000000000000000000000000000000b07c0de5";

export interface ForkBotVmRuntimeReceipt {
  readonly owner: string;
  readonly executor: string;
  readonly artifactSha256: string;
  readonly runtimeCodeSha256: string;
}

export interface BotVmRuntimeCode {
  readonly code: string;
  readonly keccak256: string;
}

export function dryRunBotVmCodeOverrideEnabled(
  flag: string | undefined,
  dryRun: boolean,
  blockScanSubmit: boolean,
): boolean {
  if (flag !== undefined && flag !== "0" && flag !== "1") {
    throw new Error("SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE must be 0 or 1");
  }
  if (flag !== "1") return false;
  if (!dryRun || blockScanSubmit) {
    throw new Error("SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE requires dry-run with block-scan submission disabled");
  }
  return true;
}

/** Read once at startup; callers retain these exact owner-bound bytes per run. */
export function loadBotVmRuntimeCode(owner: string): BotVmRuntimeCode {
  const code = patchedBotVmRuntime(ethers.getAddress(owner)).toLowerCase();
  return Object.freeze({ code, keccak256: ethers.keccak256(code) });
}

/** Load BotVM v3 runtime artifact (`out/BotVM.sol/BotVM.v3.json`) bound to `owner`. */
export function loadBotVmV3RuntimeCode(owner: string): BotVmRuntimeCode {
  const code = patchedBotVmRuntime(ethers.getAddress(owner), botVmArtifact("BotVM.v3.json").parsed).toLowerCase();
  return Object.freeze({ code, keccak256: ethers.keccak256(code) });
}

/** Load BotVM v4 runtime artifact (`out/BotVM.sol/BotVM.v4.json`) bound to `owner`. */
export function loadBotVmV4RuntimeCode(owner: string): BotVmRuntimeCode {
  const code = patchedBotVmRuntime(ethers.getAddress(owner), botVmArtifact("BotVM.v4.json").parsed).toLowerCase();
  return Object.freeze({ code, keccak256: ethers.keccak256(code) });
}

/** Load BotVM v5 runtime artifact (`out/BotVM.sol/BotVM.v5.json`) bound to `owner`. */
export function loadBotVmV5RuntimeCode(owner: string): BotVmRuntimeCode {
  const code = patchedBotVmRuntime(ethers.getAddress(owner), botVmArtifact("BotVM.v5.json").parsed).toLowerCase();
  return Object.freeze({ code, keccak256: ethers.keccak256(code) });
}

/** Earlier V4 builds support dynamic calls but lack the optional group opcode. */
export function supportsBotVmV4TrySubscripts(code: string | undefined): boolean {
  return code?.toLowerCase().includes("424f54564d563416") ?? false;
}

/** BotVM v5 builds support opcode 0x17 DYNAMIC_WETH_SWEEP. */
export function supportsBotVmV5DynamicSweep(code: string | undefined): boolean {
  return code?.toLowerCase().includes("424f54564d563517") ?? false;
}

export function forkBotVmInstallationEnabled(
  blindProductionAudit: boolean,
  flag: string | undefined,
): boolean {
  if (flag !== undefined && flag !== "0" && flag !== "1") {
    throw new Error("SEARCHER_BLIND_INSTALL_FORK_BOTVM must be 0 or 1");
  }
  if (!blindProductionAudit && flag === "1") {
    throw new Error("SEARCHER_BLIND_INSTALL_FORK_BOTVM is replay-only");
  }
  return blindProductionAudit && flag === "1";
}

const BOTVM_EXECUTE_SELECTOR_BYTES = Buffer.from(BOTVM_EXECUTE_SELECTOR.slice(2), "hex");
const BOTVM_EXECUTE_RAW_SELECTOR = ethers.id("executeRaw()").slice(0, 10);
const BOTVM_EXECUTE_RAW_SELECTOR_BYTES = Buffer.from(BOTVM_EXECUTE_RAW_SELECTOR.slice(2), "hex");

export function buildExecuteCalldataBytes(script: Uint8Array): Uint8Array {
  const paddedLen = (script.length + 31) & ~31;
  const out = Buffer.alloc(4 + 32 + 32 + paddedLen);
  BOTVM_EXECUTE_SELECTOR_BYTES.copy(out, 0);
  out[35] = 0x20; // offset = 32
  out.writeUInt32BE(script.length >>> 0, 64);
  if (script.length > 0) {
    Buffer.from(script.buffer, script.byteOffset, script.byteLength).copy(out, 68);
  }
  return out;
}

export function buildExecuteCalldata(script: Uint8Array): string {
  const bytes = buildExecuteCalldataBytes(script);
  return `0x${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex")}`;
}

export function buildRawExecuteCalldataBytes(script: Uint8Array): Uint8Array {
  if (!canUseRawExecuteCalldata(script)) throw new Error("script requires ABI entry context");
  const out = Buffer.allocUnsafe(4 + script.length);
  BOTVM_EXECUTE_RAW_SELECTOR_BYTES.copy(out, 0);
  Buffer.from(script.buffer, script.byteOffset, script.byteLength).copy(out, 4);
  return out;
}

/** Explicit new-executor entry. Existing deployed executors keep the ABI path.
 * Callers must final-sim and submit this exact returned input, never swap it
 * after simulation. The uncompressed script remains the diagnostic witness. */
export function buildRawExecuteCalldata(script: Uint8Array): string {
  // Only raw-entry-independent runtime programs qualify. Reading an outer
  // ABI word would change meaning; callback calldata remains a separate frame.
  if (!canUseRawExecuteCalldata(script)) throw new Error("script requires ABI entry context");
  return BOTVM_EXECUTE_RAW_SELECTOR + Buffer.from(script.buffer, script.byteOffset, script.byteLength).toString("hex");
}

export function rawExecutionEntryEnabled(flag: string | undefined): boolean {
  if (flag !== undefined && flag !== "0" && flag !== "1") throw new Error("SEARCHER_BOTVM_RAW_ENTRY must be 0 or 1");
  return flag === "1";
}

export function canUseRawExecuteCalldata(script: Uint8Array): boolean {
  const u24 = (p: number) => script[p]! * 65536 + script[p + 1]! * 256 + script[p + 2]!;
  const walk = (start: number, end: number, depth: number): boolean => {
    if (depth > 8 || end - start < 2 || (script[start] !== 1 && script[start] !== 2)) return false;
    const sequence = script[start] === 2;
    let p = start + 1, count = 0;
    while (p < end) {
      if (++count > 128) return false;
      const op = script[p]!;
      if (sequence && op !== 9 && op !== 10 && op !== 11 && op !== 12) return false;
      let size: number | undefined = ({ 0: 34, 2: 5, 3: 3, 4: 74, 5: 2, 6: 5, 9: 34, 11: 37 } as Record<number, number>)[op];
      if (op === 1) {
        if (p + 30 > end) return false;
        const at = p + 30 + script[p + 29]! * 4;
        if (at + 3 > end) return false;
        size = at + 3 + u24(at) - p;
      } else if (op === 12 && sequence) {
        if (p + 30 > end) return false;
        size = 30 + u24(p + 27);
      } else if (op === 10) {
        if (p + 24 > end) return false;
        size = 24 + u24(p + 21);
      } else if (op === 8) {
        if (p + 7 > end) return false;
        size = 7 + u24(p + 4);
        if (p + size > end || !walk(p + 7, p + size, depth + 1)) return false;
      }
      // In particular, opcode 7 reads this call frame's original calldata.
      if (size === undefined || p + size > end) return false;
      p += size;
    }
    return p === end;
  };
  if (script.length >= 3 && script[0] === 15 && script[1] === 2) return walk(1, script.length, 0);
  if (script.length >= 38 && script[0] === 14 && u24(33) === script.length - 36) {
    return walk(36, script.length, 0);
  }
  // Direct BotVM v2 opcode streams (0x00 CALL, 0x01 CALL+VALUE, 0x02 SET_FIELD2,
  // 0x03 RETURN, 0x04 WETH_UNWRAP, 0x05 CLEAR_STATE, 0x08 ASSERT_BALANCE_GTE,
  // 0x0a ENSURE_ALLOWANCE, and embedded 0x0e/0x0f segments) never read outer ABI
  // calldata (callback field2 offsets apply only to inner protocol callback frames).
  if (script.length === 0) return false;
  let ip = 0;
  let ops = 0;
  let hasCall = false;
  while (ip < script.length) {
    if (++ops > 128) return false;
    const op = script[ip++]!;
    if (op === 0x00) {
      if (ip + 23 > script.length) return false;
      const len = u24(ip + 20);
      ip += 23 + len;
      hasCall = true;
    } else if (op === 0x01) {
      if (ip + 35 > script.length) return false;
      const len = u24(ip + 32);
      ip += 35 + len;
      hasCall = true;
    } else if (op === 0x02) {
      ip += 3;
    } else if (op === 0x03) {
      if (ip + 3 > script.length) return false;
      const len = u24(ip);
      ip += 3 + len;
    } else if (op === 0x04 || op === 0x05) {
      // 0-byte payload
    } else if (op === 0x08) {
      ip += 52;
    } else if (op === 0x0a) {
      ip += 104;
      hasCall = true;
    } else if (op === 0x0e) {
      if (ip + 35 > script.length) return false;
      const len = u24(ip + 32);
      if (ip + 35 + len > script.length || !walk(ip + 35, ip + 35 + len, 0)) return false;
      ip += 35 + len;
      hasCall = true;
    } else if (op === 0x10) {
      // BotVM v2/v3 NATIVE_COINBASE_SWEEP: [0x10][bribeWei:12][minProfitWei:12][innerScript...]
      if (ip + 24 >= script.length) return false;
      return canUseRawExecuteCalldata(script.subarray(ip + 24));
    } else if (op === 0x11) {
      // BotVM v3 CALL_CB: [0x11][field2:2][target:20][len:2][payload:N]
      if (ip + 24 > script.length) return false;
      const field2 = (script[ip]! << 8) | script[ip + 1]!;
      if (field2 === 0) return false;
      const len = (script[ip + 22]! << 8) | script[ip + 23]!;
      ip += 24 + len;
      hasCall = true;
    } else if (op === 0x12) {
      // BotVM v3 FAST_WETH_SWEEP: [0x12][bribeWei:12][minPostWeth:12][withdrawAmt:12][innerScript...]
      if (ip + 36 >= script.length) return false;
      return canUseRawExecuteCalldata(script.subarray(ip + 36));
    } else if (op === 0x13) {
      // BotVM v4 DYN_CALL: [0x13][flags:1][field2:2][target:20][patch1:2][patch2:2][retOff:2][len:2][payload:N]
      if (ip + 31 > script.length) return false;
      const flags = script[ip]!;
      // Top-level executeRaw() frame has no protocol callback calldata, so LOAD_CB_DEBT (0x40) is invalid at top level.
      if ((flags & 0x40) !== 0) return false;
      if ((flags & 0x01) !== 0) {
        const field2 = (script[ip + 1]! << 8) | script[ip + 2]!;
        if (field2 === 0) return false;
      }
      const len = (script[ip + 29]! << 8) | script[ip + 30]!;
      ip += 31 + len;
      hasCall = true;
    } else if (op === 0x14) {
      // BotVM v4 DYN_CAPTURE: mode 0/1 = 21B, mode 4 = 17B; modes 2/3 read callback calldata (forbidden at top level).
      if (ip + 1 > script.length) return false;
      const mode = script[ip]!;
      if (mode === 0 || mode === 1) {
        ip += 21;
      } else if (mode === 4) {
        ip += 17;
      } else {
        return false;
      }
    } else if (op === 0x15) {
      // BotVM v4 PROFIT_DELTA_GUARD: [0x15][token:20][minProfit:12][innerScript...]
      if (ip + 32 >= script.length) return false;
      return canUseRawExecuteCalldata(script.subarray(ip + 32));
    } else if (op === 0x16) {
      // Each child gets its own execSubscript ABI frame regardless of the outer entry.
      if (ip === script.length) return false;
      while (ip < script.length) {
        if (ip + 6 > script.length || !u24(ip) || !u24(ip + 3)) return false;
        ip += 6 + u24(ip + 3);
      }
      return ip === script.length;
    } else if (op === 0x17) {
      // BotVM v5 DYNAMIC_WETH_SWEEP: [0x17][gasBudgetFloorWei:12][baseBilledGas:4][expectedInnerGas:4][minNetProfitWei:8][shareBps:2][innerScript...]
      if (ip + 30 >= script.length) return false;
      return canUseRawExecuteCalldata(script.subarray(ip + 30));
    } else {
      return false;
    }
    if (ip > script.length) return false;
  }
  return hasCall && ip === script.length;
}

export async function installForkBotVm(
  provider: ethers.JsonRpcProvider,
  owner = DEFAULT_SEARCHER_OWNER,
  executor = DEFAULT_SEARCHER_EXECUTOR,
): Promise<string> {
  const addr = ethers.getAddress(executor);
  const runtime = patchedBotVmRuntime(owner);
  await provider.send("anvil_setCode", [addr, runtime]);
  await provider.send("anvil_setBalance", [
    ethers.getAddress(owner),
    "0x56bc75e2d63100000",
  ]);
  await provider.send("anvil_impersonateAccount", [ethers.getAddress(owner)]);
  const code = await provider.getCode(addr);
  if (code.toLowerCase() !== runtime.toLowerCase()) {
    throw new Error(`failed to install exact BotVM runtime at ${addr}`);
  }
  return addr;
}

/**
 * Content binding for the exact fork-only BotVM bytes installed above.
 * The receipt contains no path and is safe to embed in replay evidence.
 */
export function forkBotVmRuntimeReceipt(
  owner = DEFAULT_SEARCHER_OWNER,
  executor = DEFAULT_SEARCHER_EXECUTOR,
): ForkBotVmRuntimeReceipt {
  const artifact = botVmArtifact();
  const runtime = patchedBotVmRuntime(owner, artifact.parsed);
  return Object.freeze({
    owner: ethers.getAddress(owner).toLowerCase(),
    executor: ethers.getAddress(executor).toLowerCase(),
    artifactSha256: createHash("sha256")
      .update(artifact.raw)
      .digest("hex"),
    runtimeCodeSha256: createHash("sha256")
      .update(Buffer.from(ethers.getBytes(runtime)))
      .digest("hex"),
  });
}

function botVmArtifact(fileName = "BotVM.json"): {
  readonly raw: string;
  readonly parsed: {
    readonly deployedBytecode?: {
      readonly object?: string;
      readonly immutableReferences?: Record<
        string,
        Array<{ start: number; length: number }>
      >;
    };
  };
} {
  const here = dirname(fileURLToPath(import.meta.url));
  const artifactPath = resolve(here, `../../../../out/BotVM.sol/${fileName}`);
  const raw = readFileSync(artifactPath, "utf8");
  return { raw, parsed: JSON.parse(raw) };
}

function patchedBotVmRuntime(
  owner: string,
  artifact = botVmArtifact().parsed,
): string {
  let runtime: string | undefined = artifact.deployedBytecode?.object;
  const refs = artifact.deployedBytecode?.immutableReferences ?? {};
  if (!runtime || runtime === "0x") {
    throw new Error("BotVM artifact missing deployed bytecode; run forge build");
  }

  for (const refList of Object.values(refs) as Array<Array<{ start: number; length: number }>>) {
    for (const ref of refList) {
      const encoded = ethers.zeroPadValue(owner, ref.length).slice(2);
      const start = 2 + ref.start * 2;
      const end = start + ref.length * 2;
      runtime = runtime.slice(0, start) + encoded + runtime.slice(end);
    }
  }
  return runtime;
}

export async function readTokenDeltas(params: {
  provider: ethers.JsonRpcProvider;
  account: string;
  tokens: Array<{ symbol: string; address: string }>;
  before: Record<string, bigint>;
}): Promise<Record<string, bigint>> {
  const erc20 = new ethers.Interface(["function balanceOf(address) view returns (uint256)"]);
  const deltas: Record<string, bigint> = {};
  for (const token of params.tokens) {
    const result = await params.provider.call({
      to: token.address,
      data: erc20.encodeFunctionData("balanceOf", [params.account]),
    });
    const post = BigInt(result);
    const delta = post - (params.before[token.symbol] ?? 0n);
    if (delta !== 0n) deltas[token.symbol] = delta;
  }
  return deltas;
}
