/**
 * 1-TX BotVM Dust Seeder (reusable for BotVM v2 & future BotVM v3)
 *
 * Uses BotVM's own executeRaw() to buy dust (>= 2 wei) of all core intermediate
 * tokens directly into the BotVM contract in a single mainnet transaction.
 *
 * Usage:
 *   # Dry-run (default, eth_simulateV1 only, prints verified tx params & post balances):
 *   node --import tsx scripts/seed-botvm-dust.mts
 *
 *   # Execute on mainnet (requires Owner EOA PRIVATE_KEY in env):
 *   PRIVATE_KEY=0x... node --import tsx scripts/seed-botvm-dust.mts --send
 *
 *   # For a brand-new BotVM contract (e.g. BotVM v3 with 0 initial balance), pass
 *   # --botvm <addr> --seed-from-eth (wraps 0.000015 ETH + buys USDC, USDT + 7 tokens):
 *   PRIVATE_KEY=0x... node --import tsx scripts/seed-botvm-dust.mts --botvm 0x... --seed-from-eth --send
 */
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { ethers } from "/opt/mev-cloud/work/json-all-contlive-r3/listener/node_modules/ethers/lib.esm/index.js";
import {
  concatBytes,
  encodeCall,
  encodeCallValue,
  encodeClearState,
  encodeSetField2,
} from "/opt/mev-cloud/work/json-all-contlive-r3/listener/src/encoder.js";
import { buildRawExecuteCalldata } from "/opt/mev-cloud/work/json-all-contlive-r3/listener/src/shared/executor/botvm-executor.js";
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_OWNER,
} from "/opt/mev-cloud/work/json-all-contlive-r3/listener/src/searcher/production-startup-package.mjs";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};

const botvm = ethers.getAddress(opt("--botvm", PRODUCTION_BOTVM_ADDRESS));
const owner = ethers.getAddress(opt("--owner", PRODUCTION_BOTVM_OWNER));
const seedFromEth = flag("--seed-from-eth");
const doSend = flag("--send");
const explicitEnvFile = opt("--env-file", "");
const keyStdin = flag("--key-stdin");
const rpcPath = opt("--rpc-config", "/home/eunice/ds-rpc.json");

function loadPrivateKeyFromEnvOrFile(): string | null {
  const normalize = (v: string | undefined) => {
    if (!v) return null;
    const trimmed = v.trim();
    if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(trimmed)) return null;
    return trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed : "0x" + trimmed;
  };
  if (keyStdin) {
    const raw = readFileSync(0, "utf8").trim();
    const fromPlain = normalize(raw);
    if (fromPlain) return fromPlain;
    try {
      const parsed = JSON.parse(raw) as { OWNER_PRIVATE_KEY?: string; PRIVATE_KEY?: string };
      const fromJson = normalize(parsed.OWNER_PRIVATE_KEY) ?? normalize(parsed.PRIVATE_KEY);
      if (fromJson) return fromJson;
    } catch {
      // fall through
    }
    try {
      const parsedEnv = parseEnv(raw);
      const fromEnvText = normalize(parsedEnv.OWNER_PRIVATE_KEY) ?? normalize(parsedEnv.PRIVATE_KEY);
      if (fromEnvText) return fromEnvText;
    } catch {
      // fall through
    }
    return null;
  }
  const direct = normalize(process.env.OWNER_PRIVATE_KEY) ?? normalize(process.env.PRIVATE_KEY);
  if (direct) return direct;

  const candidates = explicitEnvFile
    ? [resolve(explicitEnvFile)]
    : [
        resolve(process.cwd(), ".env"),
        "/opt/mev-cloud/work/json-all-contlive-r3/.env",
        "/opt/mev-cloud/work/json-all-contlive-r3/listener/.env",
        resolve(homedir(), ".env"),
      ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = parseEnv(readFileSync(file, "utf8"));
      const hit = normalize(parsed.OWNER_PRIVATE_KEY) ?? normalize(parsed.PRIVATE_KEY);
      if (hit) {
        console.log(`Loaded owner key from ${file}`);
        return hit;
      }
    } catch {
      // ignore unreadable candidate
    }
  }
  return null;
}

const rpcCfg = JSON.parse(readFileSync(rpcPath, "utf8"));
const rpcUrl: string =
  process.env.RPC_URL || rpcCfg.rpcUrl || rpcCfg.url || rpcCfg.http || Object.values(rpcCfg)[0];

async function rpc(method: string, params: unknown[]) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: unknown };
  if (j.error) throw new Error(`${method} error: ${JSON.stringify(j.error)}`);
  return j.result;
}

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const MIN_SQRT_PRICE = 4295128740n;
const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970341n;

const v3Iface = new ethers.Interface([
  "function token0() view returns (address)",
  "function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes data) returns (int256, int256)",
]);
const ercIface = new ethers.Interface([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);

interface DustSwap {
  sym: string;
  tokenOut: string;
  tokenIn: string;
  pool: string;
  amountIn: bigint;
}

// Liquid Ethereum mainnet UniV3 pools for each core intermediate token
const allSwaps: DustSwap[] = [
  ...(seedFromEth
    ? [
        { sym: "USDC", tokenOut: USDC, tokenIn: WETH, pool: "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640", amountIn: 1_000_000_000_000n },
        { sym: "USDT", tokenOut: USDT, tokenIn: WETH, pool: "0x11b815efb8f581194ae79006d24e0d814b7697f6", amountIn: 1_000_000_000_000n },
      ]
    : []),
  { sym: "WBTC",   tokenOut: "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", tokenIn: WETH, pool: "0x4585fe77225b41b697c938b018e2ac67ac5a20c0", amountIn: 2_000_000_000_000n },
  { sym: "DAI",    tokenOut: "0x6b175474e89094c44da98b954eedeac495271d0f", tokenIn: WETH, pool: "0x60594a405d53811d3bc4766596efd80fd545a270", amountIn: 10_000_000_000n },
  { sym: "USDS",   tokenOut: "0xdc035d45d973e3ec169d2276ddab16f1e407384f", tokenIn: USDC, pool: "0xa66a2770bc0e0c65b63b5a3bb4560e90f95d6146", amountIn: 10n },
  { sym: "PYUSD",  tokenOut: "0x6c3ea9036406852006290770bedfcaba0e23a0e8", tokenIn: USDC, pool: "0x13394005c1012e708fce1eb974f1130fdc73a5ce", amountIn: 10n },
  { sym: "crvUSD", tokenOut: "0xf939e0a03fb07f59a73314e73794be0e57ac1b4e", tokenIn: USDC, pool: "0x084565106618419274beed1b4ad4bdff77c5f90f", amountIn: 10n },
  { sym: "ENA",    tokenOut: "0x57e114b691db790c35207b2e685d4a43181e6061", tokenIn: WETH, pool: "0x08b8cebfca0f49a9303bab1cc4e2c25d280f2c00", amountIn: 10_000_000_000n },
  { sym: "ARB",    tokenOut: "0xb50721bcf8d664c30412cfbc6cf7a15145234ad1", tokenIn: WETH, pool: "0x59354356ec5d56306791873f567d61ebf11dfbd5", amountIn: 10_000_000_000n },
];

// Check current balances so we skip tokens that already have >= 1 wei (unless --force)
const MC3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const mcIface = new ethers.Interface([
  "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[])",
]);
const preBalCalls = allSwaps.map((s) => ({
  target: s.tokenOut,
  allowFailure: true,
  callData: ercIface.encodeFunctionData("balanceOf", [botvm]),
}));
const preBalRaw = (await rpc("eth_call", [{ to: MC3, data: mcIface.encodeFunctionData("aggregate3", [preBalCalls]) }, "latest"])) as string;
const [preBalDec] = mcIface.decodeFunctionResult("aggregate3", preBalRaw);

const swaps = flag("--force")
  ? allSwaps
  : allSwaps.filter((_, i) => {
      const r = preBalDec[i];
      return !(r.success && r.returnData.length === 66 && BigInt(r.returnData) > 0n);
    });

if (swaps.length === 0) {
  console.log(`All target dust tokens already have >0 balance on ${botvm}. Nothing to do.`);
  process.exit(0);
}

const t0Calls = swaps.map((s) => ({ target: s.pool, allowFailure: false, callData: v3Iface.encodeFunctionData("token0") }));
const t0Raw = (await rpc("eth_call", [{ to: MC3, data: mcIface.encodeFunctionData("aggregate3", [t0Calls]) }, "latest"])) as string;
const [t0Decoded] = mcIface.decodeFunctionResult("aggregate3", t0Raw);

const ops: Uint8Array[] = [];
// Note: executeRaw() is non-payable on BotVM v2, so --seed-from-eth wraps ETH already sitting on BotVM (or send ETH to BotVM first).
if (seedFromEth) {
  ops.push(encodeCallValue(WETH, 10_000_000_000_000n, ethers.getBytes("0xd0e30db0"))); // WETH.deposit{value: 0.00001 ETH}()
}

for (let i = 0; i < swaps.length; i++) {
  const s = swaps[i]!;
  const token0 = v3Iface.decodeFunctionResult("token0", t0Decoded[i].returnData)[0].toLowerCase();
  const zeroForOne = s.tokenIn.toLowerCase() === token0;
  const limit = zeroForOne ? MIN_SQRT_PRICE : MAX_SQRT_PRICE;
  const transferCall = encodeCall(
    s.tokenIn,
    ethers.getBytes(ercIface.encodeFunctionData("transfer", [s.pool, s.amountIn])),
  );
  const cbPayload = concatBytes(encodeClearState(), transferCall);
  const swapCalldata = ethers.getBytes(
    v3Iface.encodeFunctionData("swap", [botvm, zeroForOne, s.amountIn, limit, cbPayload]),
  );
  ops.push(encodeSetField2(132), encodeCall(s.pool, swapCalldata), encodeClearState());
}

const script = concatBytes(...ops);
const calldata = buildRawExecuteCalldata(script);

// Verify via eth_simulateV1 on latest block before doing anything
const checkTokens: [string, string][] = [
  ["WETH", WETH],
  ["USDC", USDC],
  ["USDT", USDT],
  ...swaps.filter((s) => s.tokenOut !== USDC && s.tokenOut !== USDT).map((s) => [s.sym, s.tokenOut] as [string, string]),
];
const balCalls = checkTokens.map(([, addr]) => ({
  from: owner,
  to: addr,
  data: ercIface.encodeFunctionData("balanceOf", [botvm]),
  gas: "0x30000",
}));
const latestBlock = (await rpc("eth_getBlockByNumber", ["latest", false])) as { number: string; baseFeePerGas: string };
const baseFee = BigInt(latestBlock.baseFeePerGas);
const ethSeedWei = 20_000_000_000_000n; // 0.00002 ETH (leaves 0.00001 ETH native dust + wraps 0.00001 WETH)
const botvmEthBal = BigInt((await rpc("eth_getBalance", [botvm, "latest"])) as string);
const needsEthSeed = seedFromEth && botvmEthBal < ethSeedWei;

const sim = (await rpc("eth_simulateV1", [
  {
    blockStateCalls: [
      {
        ...(needsEthSeed ? { stateOverrides: { [botvm]: { balance: ethers.toQuantity(ethSeedWei) } } } : {}),
        calls: [
          { from: owner, to: botvm, data: calldata, value: "0x0", gas: "0x2dc6c0", gasPrice: latestBlock.baseFeePerGas },
          ...balCalls,
        ],
      },
    ],
    validation: false,
  },
  "latest",
])) as Array<{ calls: Array<{ status: string; gasUsed: string; returnData: string; error?: unknown }> }>;

const main = sim[0]!.calls[0]!;
const gasUsed = BigInt(main.gasUsed);
const estCostWei = gasUsed * baseFee;
console.log(`=== 1-TX BotVM Dust Seeding Simulation (block ${Number(latestBlock.number)}, baseFee=${ethers.formatUnits(baseFee, "gwei")} gwei) ===`);
console.log(`targetBotVM=${botvm} swaps=${swaps.map((s) => s.sym).join(",")} status=${main.status} gasUsed=${gasUsed} estGasCost=${ethers.formatEther(estCostWei)} ETH`);
if (main.status !== "0x1") {
  console.error("Simulation REVERTED:", main.error);
  process.exit(1);
}
for (let i = 0; i < checkTokens.length; i++) {
  const c = sim[0]!.calls[i + 1]!;
  const bal = c.status === "0x1" && c.returnData.length === 66 ? BigInt(c.returnData) : -1n;
  console.log(`  post ${checkTokens[i]![0].padEnd(7)} (${checkTokens[i]![1]}): ${bal} wei`);
}

if (!doSend) {
  console.log("\n=== Dry-Run Complete (no tx sent). To execute on-chain from local .env: ===");
  console.log(`/opt/mev-cloud/node-v26.0.0-linux-x64/bin/node --import tsx /opt/mev-cloud/work/json-all-contlive-r3/scripts/seed-botvm-dust.mts --env-file <你的.env路径> --send`);
  console.log(`(也支持自动读取当前目录/仓库/~/ 下的 .env 中的 OWNER_PRIVATE_KEY 或 PRIVATE_KEY)`);
  process.exit(0);
}

const pk = loadPrivateKeyFromEnvOrFile();
if (!pk) {
  console.error("ERROR: --send requires OWNER_PRIVATE_KEY or PRIVATE_KEY in env or via --env-file <path>.");
  process.exit(1);
}
const provider = new ethers.JsonRpcProvider(rpcUrl);
const wallet = new ethers.Wallet(pk, provider);
if (wallet.address.toLowerCase() !== owner.toLowerCase()) {
  console.error(`ERROR: PRIVATE_KEY address ${wallet.address} does not match BotVM owner ${owner}.`);
  process.exit(1);
}
const feeData = await provider.getFeeData();
const maxPriorityFeePerGas = ethers.parseUnits("0.05", "gwei");
const maxFeePerGas = (feeData.maxFeePerGas ?? baseFee * 2n) + maxPriorityFeePerGas;
if (needsEthSeed) {
  const topUp = ethSeedWei - botvmEthBal;
  const fundTx = await wallet.sendTransaction({
    to: botvm,
    value: topUp,
    gasLimit: 30_000n,
    maxFeePerGas,
    maxPriorityFeePerGas,
  });
  console.log(`\nFunded new BotVM with ${ethers.formatEther(topUp)} ETH: tx=${fundTx.hash} — waiting for confirmation...`);
  const fundRcpt = await fundTx.wait();
  console.log(`Funding confirmed in block ${fundRcpt!.blockNumber}, status=${fundRcpt!.status}`);
}
const txResp = await wallet.sendTransaction({
  to: botvm,
  value: 0n,
  data: calldata,
  gasLimit: gasUsed + 100_000n,
  maxFeePerGas,
  maxPriorityFeePerGas,
});
console.log(`\nSent tx: ${txResp.hash} — waiting for confirmation...`);
const receipt = await txResp.wait();
console.log(`Confirmed in block ${receipt!.blockNumber}, status=${receipt!.status}, gasUsed=${receipt!.gasUsed}`);
