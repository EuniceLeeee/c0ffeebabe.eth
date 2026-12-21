import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AbiCoder, concat, ethers, keccak256 } from "ethers";
import "../../adapters/index.js";
import { morphoFlashAdapter } from "../../adapters/morpho-flash.js";
import { register } from "../../adapters/registry.js";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { bytesToHex, concatBytes, encodeCall, encodeClearState, encodeSetField2 } from "../../shared/compiler/encoder.js";
import {
  loadBotVmV3RuntimeCode,
  loadBotVmV4RuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  createFastNativeSigner,
  isNativeFastSignerAvailable,
  scrubSecretFromMessage,
  signEip1559TransactionFast,
  signFlashbotsAuthHeaderFast,
  verifyNativeSignerArtifact,
  type FastSignEip1559TxInput,
} from "../../shared/fast-native-signer.js";
import {
  buildSignedBackrunTx,
  cancelBundleAtBuilder,
  sendBundleToBuilder,
  type BuilderEndpoint,
} from "../../submitter.js";
import type { ActionAdapter, ResolvedPlanNode } from "../../shared/types/plan.js";
import type { BackrunEdgeRecord, BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import { BackrunRouteCompilerImpl } from "../backrun/backrun-route-compiler.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";

register({
  ...morphoFlashAdapter,
  descriptor: {
    adapterId: "morpho-flash",
    lineage: "erc20-infra",
    edgeKind: null,
    action: "guard",
    canSendValue: false,
    leavesStandingPositionDefault: false,
  },
});

// Custom test adapter #1: variable-length compact integer encoding (non-parametric length!)
const VARLEN_FLASH_ADAPTER_ID = "test-varlen-flash-nonparametric";
const varlenFlashAdapter: ActionAdapter = {
  id: VARLEN_FLASH_ADAPTER_ID,
  isWrapper: true,
  field2Offset: 100,
  encode(node: ResolvedPlanNode, _executor: string, innerScript: Uint8Array) {
    let hexAmt = node.amount.toString(16);
    if (hexAmt.length % 2 === 1) hexAmt = "0" + hexAmt;
    const compactAmt = Buffer.from(hexAmt, "hex");
    const header = Buffer.concat([
      Buffer.from("deadbeef", "hex"),
      Buffer.from([compactAmt.length]),
      compactAmt,
    ]);
    const payload = concatBytes(header, innerScript);
    return concatBytes(
      encodeSetField2(100),
      encodeCall(node.target, payload),
      encodeClearState(),
    );
  },
  matchTrace: () => false,
};
register({
  ...varlenFlashAdapter,
  descriptor: {
    adapterId: VARLEN_FLASH_ADAPTER_ID,
    lineage: "erc20-infra",
    edgeKind: null,
    action: "guard",
    canSendValue: false,
    leavesStandingPositionDefault: false,
  },
});

// Custom test adapter #2: fixed-length calldata that embeds keccak256(amount) (non-parametric diff!)
const HASHED_FLASH_ADAPTER_ID = "test-hashed-flash-nonparametric";
const hashedFlashAdapter: ActionAdapter = {
  id: HASHED_FLASH_ADAPTER_ID,
  isWrapper: true,
  field2Offset: 100,
  encode(node: ResolvedPlanNode, _executor: string, innerScript: Uint8Array) {
    const amtWord = Buffer.from(node.amount.toString(16).padStart(64, "0"), "hex");
    const hashWord = Buffer.from(keccak256(amtWord).slice(2), "hex");
    const payload = concatBytes(Buffer.from("cafebabe", "hex"), amtWord, hashWord, innerScript);
    return concatBytes(
      encodeSetField2(100),
      encodeCall(node.target, payload),
      encodeClearState(),
    );
  },
  matchTrace: () => false,
};
register({
  ...hashedFlashAdapter,
  descriptor: {
    adapterId: HASHED_FLASH_ADAPTER_ID,
    lineage: "erc20-infra",
    edgeKind: null,
    action: "guard",
    canSendValue: false,
    leavesStandingPositionDefault: false,
  },
});

// Custom test adapter #3: percentage fee adapter (fee = (amount * 5) / 10000) where fee(1)=0, fee(2)=0, fee(1e18)=5e14
const FEE_FLASH_ADAPTER_ID = "test-fee-flash-nonparametric";
const feeFlashAdapter: ActionAdapter = {
  id: FEE_FLASH_ADAPTER_ID,
  isWrapper: true,
  field2Offset: 100,
  encode(node: ResolvedPlanNode, _executor: string, innerScript: Uint8Array) {
    const fee = (node.amount * 5n) / 10_000n;
    const repay = node.amount + fee;
    const amtWord = Buffer.from(node.amount.toString(16).padStart(64, "0"), "hex");
    const repayWord = Buffer.from(repay.toString(16).padStart(64, "0"), "hex");
    const payload = concatBytes(Buffer.from("feedface", "hex"), amtWord, repayWord, innerScript);
    return concatBytes(
      encodeSetField2(100),
      encodeCall(node.target, payload),
      encodeClearState(),
    );
  },
  matchTrace: () => false,
};
register({
  ...feeFlashAdapter,
  descriptor: {
    adapterId: FEE_FLASH_ADAPTER_ID,
    lineage: "erc20-infra",
    edgeKind: null,
    action: "guard",
    canSendValue: false,
    leavesStandingPositionDefault: false,
  },
});

const ABI = AbiCoder.defaultAbiCoder();
const OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
const EXECUTOR = "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe";
const WETH = ADDR.WETH;
const USDC = ADDR.USDC;
const POOL_A = "0x1111111111111111111111111111111111111111";
const POOL_B = "0x2222222222222222222222222222222222222222";
const MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const BLOCK_HASH_1 = "0x" + "11".repeat(32);
const BLOCK_HASH_2 = "0x" + "22".repeat(32);
const HUGE_MAX_FLASH = (1n << 127n) + (1n << 100n);

function makeSwapProgram(pool: string): string {
  const calldataTemplate = concat(["0x12345678", ABI.encode(["uint256"], [0n])]);
  return bytesToHex(
    new RuntimeAmountProgram()
      .call(pool, calldataTemplate, { patches: [{ offset: 4, reg: 0 }] })
      .bytes(),
  );
}

function makeFixture(opts?: {
  readonly actionAdapterId?: string;
  readonly runtimeCode?: string;
  readonly includeFundingChildren?: boolean;
  readonly feeRate?: bigint;
  readonly poolA?: string;
  readonly poolB?: string;
}) {
  const actionAdapterId = opts?.actionAdapterId ?? "morpho-flash";
  const poolA = opts?.poolA ?? POOL_A;
  const poolB = opts?.poolB ?? POOL_B;
  const e1: TokenEdge = {
    id: `edge-1-${poolA.slice(-4)}`,
    pool: poolA,
    poolId: poolA,
    adapterId: "uniswap-v2",
    tokenIn: WETH,
    tokenOut: USDC,
    feeBps: 30,
    resources: [poolA],
    instanceKey: `v2:${poolA}`,
  } as unknown as TokenEdge;
  const e2: TokenEdge = {
    id: `edge-2-${poolB.slice(-4)}`,
    pool: poolB,
    poolId: poolB,
    adapterId: "uniswap-v2",
    tokenIn: USDC,
    tokenOut: WETH,
    feeBps: 30,
    resources: [poolB],
    instanceKey: `v2:${poolB}`,
  } as unknown as TokenEdge;

  const shadowById = new Map<string, BackrunEdgeRecord>([
    [
      e1.id,
      {
        edgeId: e1.id,
        tokenIn: WETH,
        tokenOut: USDC,
        instanceKey: `v2:${poolA}`,
        resources: [poolA],
        conflictKey: `v2:${poolA}`,
        conflictResources: [poolA],
        leavesStandingPosition: false,
        conversion: true,
        tokenEdge: e1,
      },
    ],
    [
      e2.id,
      {
        edgeId: e2.id,
        tokenIn: USDC,
        tokenOut: WETH,
        instanceKey: `v2:${poolB}`,
        resources: [poolB],
        conflictKey: `v2:${poolB}`,
        conflictResources: [poolB],
        leavesStandingPosition: false,
        conversion: true,
        tokenEdge: e2,
      },
    ],
  ]);
  const quoteById = new Map([
    [e1.id, { amountIn: 10n ** 18n, amountOut: 3000n * 10n ** 6n }],
    [e2.id, { amountIn: 3000n * 10n ** 6n, amountOut: 101n * 10n ** 16n }],
  ]);
  const graph = {
    getEdge: (id: string) => shadowById.get(id),
    getQuote: (id: string) => quoteById.get(id),
    getPublicQuote: () => undefined,
    valueTokenInWeth: (tok: string, amt: bigint) => (tok.toLowerCase() === WETH.toLowerCase() ? amt : undefined),
    wethToTokenAmount: (tok: string, amt: bigint) => (tok.toLowerCase() === WETH.toLowerCase() ? amt : undefined),
  } as unknown as BackrunOverlayGraph;

  let buildFundingRootCount = 0;
  const fakeFundingSession = {
    fundingLiquidityView: () => ({
      borrowable: (asset: string) => (asset.toLowerCase() === WETH.toLowerCase() ? HUGE_MAX_FLASH : 0n),
    }),
    fundingChoices: (_asset: string, amount?: bigint) => {
      if (amount !== undefined && amount > HUGE_MAX_FLASH) return [];
      return [
        {
          actionAdapterId,
          fundingId: `${actionAdapterId}:weth`,
          liquidityResourceKey: MORPHO.toLowerCase(),
        },
      ];
    },
    buildFundingRoot: (req: {
      actionAdapterId: string;
      asset: string;
      amount: bigint;
      minProfit: bigint;
      children: ResolvedPlanNode[];
    }): ResolvedPlanNode => {
      buildFundingRootCount++;
      const feeRate = opts?.feeRate ?? 0n;
      const debt = req.amount + (feeRate > 0n ? (req.amount * feeRate) / 10_000n : 0n);
      const extraChildren: ResolvedPlanNode[] = opts?.includeFundingChildren
        ? [
            {
              adapterId: "assert-balance",
              target: req.asset,
              tokenIn: req.asset,
              tokenOut: req.asset,
              amount: debt + req.minProfit,
              params: {},
              children: [],
            },
            {
              adapterId: "erc20-transfer",
              target: req.asset,
              tokenIn: req.asset,
              tokenOut: req.asset,
              amount: debt,
              params: { to: MORPHO, amount: debt },
              children: [],
            },
          ]
        : [];
      return {
        adapterId: req.actionAdapterId,
        target: MORPHO,
        tokenIn: req.asset,
        tokenOut: req.asset,
        amount: req.amount,
        params: feeRate > 0n ? { fee: 0n, feeRate, feeScale: 10_000n } : {},
        children: [...req.children, ...extraChildren],
      };
    },
  } as unknown as StrictProductionRuntimeSession;

  const runtimeCode = opts?.runtimeCode ?? loadBotVmV4RuntimeCode(OWNER).code;
  const makeCompiler = () =>
    new BackrunRouteCompilerImpl({
      graph,
      getFundingSession: () => fakeFundingSession,
      getLegSession: () =>
        ({
          compileExecutionLeg: ({ edge }: { edge: TokenEdge }) => ({
            program: makeSwapProgram(edge.pool),
          }),
        }) as never,
      tokenEdgeById: new Map([
        [e1.id, e1],
        [e2.id, e2],
      ]),
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executorRuntimeCode: runtimeCode,
      preferRawEntry: true,
    });

  return {
    edgeIds: [e1.id, e2.id] as const,
    makeCompiler,
    getBuildFundingRootCount: () => buildFundingRootCount,
    resetBuildFundingRootCount: () => {
      buildFundingRootCount = 0;
    },
  };
}

function patchTemplateManually(
  templateCalldataHex: string,
  amountOffsets: readonly number[],
  minReturnOffsets: readonly number[],
  amountIn: bigint,
): string {
  const buf = Buffer.from(templateCalldataHex.slice(2), "hex");
  const amtBuf = Buffer.from(amountIn.toString(16).padStart(64, "0"), "hex");
  const minBuf = Buffer.from((amountIn + 1n).toString(16).padStart(64, "0"), "hex");
  for (const off of amountOffsets) amtBuf.copy(buf, off);
  for (const off of minReturnOffsets) minBuf.copy(buf, off);
  return `0x${buf.toString("hex")}`;
}

const TEN_EDGE_AMOUNTS: readonly bigint[] = [
  1n, // 1 wei
  2n, // a0 + 1 boundary
  255n, // 0xff -> 0x100 carry boundary
  256n, // 0x100
  65_535n, // 0xffff carry boundary
  10_000_000_000_000_000n, // 0.01 WETH (trailing 0x0000 bytes!)
  123_456_789_012_345_678n, // dense multi-byte entropy
  1_000_000_000_000_000_000n, // 1 WETH
  (1n << 64n) - 1n, // max uint64 carry boundary
  (1n << 96n) - 1n, // huge uint96 carry boundary
];

// ─── Part 1 Tests: Parametric Binary Template Cache ──────────────

test("parametric template cache matches uncached compileCycleExecution byte-for-byte across 10 edge amounts (BotVM v4 + v3) and clears on sourceBlockHash change", () => {
  for (const [label, runtimeCode, includeFundingChildren] of [
    ["BotVM v4", loadBotVmV4RuntimeCode(OWNER).code, false],
    ["BotVM v4 + multi-child funding root", loadBotVmV4RuntimeCode(OWNER).code, true],
    ["BotVM v3 (amount + minimumReturn offsets)", loadBotVmV3RuntimeCode(OWNER).code, false],
  ] as const) {
    const fixture = makeFixture({ runtimeCode, includeFundingChildren });
    const amounts = TEN_EDGE_AMOUNTS.map((a) => ({ amountInWeth: a, amountIn: a }));

    // Ground truth: fresh uncached compiler per amount (guaranteed zero cross-amount cache!)
    const uncached = amounts.map((a) => {
      const freshCompiler = fixture.makeCompiler();
      const res = freshCompiler.compileCycleExecution({
        edgeIds: fixture.edgeIds,
        amountInWeth: a.amountInWeth,
        amountIn: a.amountIn,
        sourceBlock: 26_676_192,
        sourceBlockHash: BLOCK_HASH_1,
        alreadyRotated: true,
        knownMaxFlashAmount: HUGE_MAX_FLASH,
        knownMaxFlashAmountWeth: HUGE_MAX_FLASH,
      });
      assert.ok(res, `${label}: uncached compile failed for amount=${a.amountIn}`);
      return res;
    });

    // Cached batch compile on BLOCK_HASH_1 (cold -> exactly 2 probe compiles!)
    const batchCompiler = fixture.makeCompiler();
    fixture.resetBuildFundingRootCount();
    const batch1 = batchCompiler.compileCycleExecutionBatch({
      edgeIds: fixture.edgeIds,
      amounts,
      sourceBlock: 26_676_192,
      sourceBlockHash: BLOCK_HASH_1,
      knownMaxFlashAmount: HUGE_MAX_FLASH,
      knownMaxFlashAmountWeth: HUGE_MAX_FLASH,
    });
    assert.equal(
      fixture.getBuildFundingRootCount(),
      2,
      `${label}: cold 10-amount batch must compile only 2 probe amounts, got ${fixture.getBuildFundingRootCount()}`,
    );
    assert.equal(batch1.length, amounts.length);

    for (let i = 0; i < amounts.length; i++) {
      assert.equal(
        batch1[i]!.executeCalldataHex,
        uncached[i]!.executeCalldataHex,
        `${label}: calldata mismatch at index ${i} (amount=${amounts[i]!.amountIn})`,
      );
      assert.deepEqual(
        batch1[i]!.plan,
        uncached[i]!.plan,
        `${label}: ResolvedPlan mismatch at index ${i} (amount=${amounts[i]!.amountIn})`,
      );
    }

    // Second frame on SAME block hash -> ZERO buildFundingRoot calls!
    fixture.resetBuildFundingRootCount();
    const batch2 = batchCompiler.compileCycleExecutionBatch({
      edgeIds: fixture.edgeIds,
      amounts,
      sourceBlock: 26_676_192,
      sourceBlockHash: BLOCK_HASH_1,
      knownMaxFlashAmount: HUGE_MAX_FLASH,
      knownMaxFlashAmountWeth: HUGE_MAX_FLASH,
    });
    assert.equal(
      fixture.getBuildFundingRootCount(),
      0,
      `${label}: warm same-block batch must perform 0 buildFundingRoot calls`,
    );
    for (let i = 0; i < amounts.length; i++) {
      assert.equal(batch2[i]!.executeCalldataHex, uncached[i]!.executeCalldataHex);
      assert.deepEqual(batch2[i]!.plan, uncached[i]!.plan);
    }

    // getCompiledParametricTemplate hits the warm cache with 0 compiles and patches byte-for-byte identically!
    fixture.resetBuildFundingRootCount();
    const tmpl = batchCompiler.getCompiledParametricTemplate({
      edgeIds: fixture.edgeIds,
      sourceBlock: 26_676_192,
      sourceBlockHash: BLOCK_HASH_1,
      alreadyRotated: true,
      knownMaxFlashAmount: HUGE_MAX_FLASH,
      knownMaxFlashAmountWeth: HUGE_MAX_FLASH,
    });
    assert.equal(fixture.getBuildFundingRootCount(), 0, `${label}: warm getCompiledParametricTemplate must do 0 compiles`);
    assert.ok(tmpl, `${label}: expected non-null CompiledParametricTemplate`);
    assert.ok(tmpl.amountOffsets.length >= 1, `${label}: expected >= 1 amountOffsets`);
    if (label.startsWith("BotVM v3")) {
      assert.ok(tmpl.minReturnOffsets.length >= 1, `${label}: BotVM v3 must capture minReturnOffsets`);
    }
    for (let i = 0; i < amounts.length; i++) {
      const manuallyPatched = patchTemplateManually(
        tmpl.templateCalldataHex,
        tmpl.amountOffsets,
        tmpl.minReturnOffsets,
        amounts[i]!.amountIn,
      );
      assert.equal(
        manuallyPatched,
        uncached[i]!.executeCalldataHex,
        `${label}: manual Rust-style template patch mismatch at amount=${amounts[i]!.amountIn}`,
      );
    }

    // Block hash change MUST clear parametric template cache cleanly!
    fixture.resetBuildFundingRootCount();
    const batchNextBlock = batchCompiler.compileCycleExecutionBatch({
      edgeIds: fixture.edgeIds,
      amounts,
      sourceBlock: 26_676_193,
      sourceBlockHash: BLOCK_HASH_2,
      knownMaxFlashAmount: HUGE_MAX_FLASH,
      knownMaxFlashAmountWeth: HUGE_MAX_FLASH,
    });
    assert.equal(
      fixture.getBuildFundingRootCount(),
      2,
      `${label}: new sourceBlockHash must clear template cache and re-probe (2 compiles)`,
    );
    for (let i = 0; i < amounts.length; i++) {
      assert.equal(batchNextBlock[i]!.executeCalldataHex, uncached[i]!.executeCalldataHex);
      assert.deepEqual(batchNextBlock[i]!.plan, uncached[i]!.plan);
    }

    // Repeated single compileCycleExecution calls learn template on 2nd distinct amount -> 2 compiles for all 10!
    const singleCompiler = fixture.makeCompiler();
    fixture.resetBuildFundingRootCount();
    for (let i = 0; i < amounts.length; i++) {
      const res = singleCompiler.compileCycleExecution({
        edgeIds: fixture.edgeIds,
        amountInWeth: amounts[i]!.amountInWeth,
        amountIn: amounts[i]!.amountIn,
        sourceBlock: 26_676_192,
        sourceBlockHash: BLOCK_HASH_1,
        alreadyRotated: true,
        knownMaxFlashAmount: HUGE_MAX_FLASH,
        knownMaxFlashAmountWeth: HUGE_MAX_FLASH,
      });
      assert.ok(res);
      assert.equal(res.executeCalldataHex, uncached[i]!.executeCalldataHex);
      assert.deepEqual(res.plan, uncached[i]!.plan);
    }
    assert.equal(
      fixture.getBuildFundingRootCount(),
      2,
      `${label}: 10 repeated compileCycleExecution calls on same block must compile only 2 probe amounts`,
    );
  }
});

test("cold getCompiledParametricTemplate compiles via derived probe amount and matches uncached execution", () => {
  const fixture = makeFixture({ runtimeCode: loadBotVmV4RuntimeCode(OWNER).code });
  const compiler = fixture.makeCompiler();
  fixture.resetBuildFundingRootCount();
  const tmpl = compiler.getCompiledParametricTemplate({
    edgeIds: fixture.edgeIds,
    sourceBlock: 26_676_192,
    sourceBlockHash: BLOCK_HASH_1,
    alreadyRotated: true,
    knownMaxFlashAmount: HUGE_MAX_FLASH,
    knownMaxFlashAmountWeth: HUGE_MAX_FLASH,
  });
  assert.ok(tmpl);
  assert.equal(fixture.getBuildFundingRootCount(), 2, "cold template extraction uses exactly 2 probes");

  // Subsequent batch on same block must hit with 0 compiles!
  fixture.resetBuildFundingRootCount();
  const batch = compiler.compileCycleExecutionBatch({
    edgeIds: fixture.edgeIds,
    amounts: TEN_EDGE_AMOUNTS.map((a) => ({ amountInWeth: a, amountIn: a })),
    sourceBlock: 26_676_192,
    sourceBlockHash: BLOCK_HASH_1,
    knownMaxFlashAmount: HUGE_MAX_FLASH,
    knownMaxFlashAmountWeth: HUGE_MAX_FLASH,
  });
  assert.equal(fixture.getBuildFundingRootCount(), 0);
  assert.equal(batch.length, TEN_EDGE_AMOUNTS.length);
  for (const item of batch) {
    assert.equal(
      patchTemplateManually(tmpl.templateCalldataHex, tmpl.amountOffsets, tmpl.minReturnOffsets, item.amountIn),
      item.executeCalldataHex,
    );
  }
});

test("parametric template cache enforces 256-entry LRU bound within a single block", () => {
  const v4Code = loadBotVmV4RuntimeCode(OWNER).code;
  const edgeMap = new Map<string, TokenEdge>();
  const shadowById = new Map<string, BackrunEdgeRecord>();
  const quoteById = new Map<string, { amountIn: bigint; amountOut: bigint }>();

  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < 260; i++) {
    const poolA = `0x${(0x100000 + i * 2).toString(16).padStart(40, "0")}`;
    const poolB = `0x${(0x100001 + i * 2).toString(16).padStart(40, "0")}`;
    const e1 = {
      id: `lru-e1-${i}`,
      pool: poolA,
      poolId: poolA,
      adapterId: "uniswap-v2",
      tokenIn: WETH,
      tokenOut: USDC,
      feeBps: 30,
      resources: [poolA],
      instanceKey: `v2:${poolA}`,
    } as unknown as TokenEdge;
    const e2 = {
      id: `lru-e2-${i}`,
      pool: poolB,
      poolId: poolB,
      adapterId: "uniswap-v2",
      tokenIn: USDC,
      tokenOut: WETH,
      feeBps: 30,
      resources: [poolB],
      instanceKey: `v2:${poolB}`,
    } as unknown as TokenEdge;
    edgeMap.set(e1.id, e1);
    edgeMap.set(e2.id, e2);
    shadowById.set(e1.id, {
      edgeId: e1.id,
      tokenIn: WETH,
      tokenOut: USDC,
      instanceKey: `v2:${poolA}`,
      resources: [poolA],
      conflictKey: `v2:${poolA}`,
      conflictResources: [poolA],
      leavesStandingPosition: false,
      conversion: true,
      tokenEdge: e1,
    });
    shadowById.set(e2.id, {
      edgeId: e2.id,
      tokenIn: USDC,
      tokenOut: WETH,
      instanceKey: `v2:${poolB}`,
      resources: [poolB],
      conflictKey: `v2:${poolB}`,
      conflictResources: [poolB],
      leavesStandingPosition: false,
      conversion: true,
      tokenEdge: e2,
    });
    quoteById.set(e1.id, { amountIn: 10n ** 18n, amountOut: 3000n * 10n ** 6n });
    quoteById.set(e2.id, { amountIn: 3000n * 10n ** 6n, amountOut: 101n * 10n ** 16n });
    pairs.push([e1.id, e2.id]);
  }

  let buildCount = 0;
  const fakeFundingSession = {
    fundingLiquidityView: () => ({ borrowable: () => HUGE_MAX_FLASH }),
    fundingChoices: () => [{ actionAdapterId: "morpho-flash", fundingId: "morpho:weth", liquidityResourceKey: MORPHO.toLowerCase() }],
    buildFundingRoot: (req: { actionAdapterId: string; asset: string; amount: bigint; children: ResolvedPlanNode[] }): ResolvedPlanNode => {
      buildCount++;
      return {
        adapterId: req.actionAdapterId,
        target: MORPHO,
        tokenIn: req.asset,
        tokenOut: req.asset,
        amount: req.amount,
        params: {},
        children: req.children,
      };
    },
  } as unknown as StrictProductionRuntimeSession;

  const compiler = new BackrunRouteCompilerImpl({
    graph: {
      getEdge: (id: string) => shadowById.get(id),
      getQuote: (id: string) => quoteById.get(id),
      getPublicQuote: () => undefined,
      valueTokenInWeth: (_t: string, a: bigint) => a,
      wethToTokenAmount: (_t: string, a: bigint) => a,
    } as unknown as BackrunOverlayGraph,
    getFundingSession: () => fakeFundingSession,
    getLegSession: () =>
      ({
        compileExecutionLeg: ({ edge }: { edge: TokenEdge }) => ({ program: makeSwapProgram(edge.pool) }),
      }) as never,
    tokenEdgeById: edgeMap,
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    executorRuntimeCode: v4Code,
    preferRawEntry: true,
  });

  const threeAmounts = [10n ** 15n, 5n * 10n ** 15n, 20n * 10n ** 15n].map((a) => ({ amountInWeth: a, amountIn: a }));
  for (const edgeIds of pairs) {
    const res = compiler.compileCycleExecutionBatch({
      edgeIds,
      amounts: threeAmounts,
      sourceBlock: 26_676_192,
      sourceBlockHash: BLOCK_HASH_1,
      knownMaxFlashAmount: HUGE_MAX_FLASH,
      knownMaxFlashAmountWeth: HUGE_MAX_FLASH,
    });
    assert.equal(res.length, 3);
  }

  // Newest entry (index 259) must still be cached (0 compiles), while oldest entry (index 0) was evicted (>256 -> 2 compiles).
  buildCount = 0;
  compiler.compileCycleExecutionBatch({
    edgeIds: pairs[259]!,
    amounts: threeAmounts,
    sourceBlock: 26_676_192,
    sourceBlockHash: BLOCK_HASH_1,
    knownMaxFlashAmount: HUGE_MAX_FLASH,
    knownMaxFlashAmountWeth: HUGE_MAX_FLASH,
  });
  assert.equal(buildCount, 0, "most-recent entry must remain in 256-entry LRU cache");

  buildCount = 0;
  compiler.compileCycleExecutionBatch({
    edgeIds: pairs[0]!,
    amounts: threeAmounts,
    sourceBlock: 26_676_192,
    sourceBlockHash: BLOCK_HASH_1,
    knownMaxFlashAmount: HUGE_MAX_FLASH,
    knownMaxFlashAmountWeth: HUGE_MAX_FLASH,
  });
  assert.equal(buildCount, 2, "oldest entry (>256) must have been evicted by LRU bound");
});

test("non-parametric / varying-length / hash-dependent / fee-bearing adapters safely bypass template patching without corrupting bytes", () => {
  const v3Code = loadBotVmV3RuntimeCode(OWNER).code;
  const testAmounts = [
    1n,
    2n,
    255n,
    256n,
    10_000_000_000_000_000n,
    1_000_000_000_000_000_000n,
    (1n << 96n) - 1n,
  ].map((a) => ({ amountInWeth: a, amountIn: a }));

  for (const [label, actionAdapterId, feeRate] of [
    ["varying-length compact int", VARLEN_FLASH_ADAPTER_ID, 0n],
    ["fixed-length keccak256(amount) diff", HASHED_FLASH_ADAPTER_ID, 0n],
    ["percentage fee (fee=0 at 1n/2n, non-zero at 1e18)", FEE_FLASH_ADAPTER_ID, 5n],
  ] as const) {
    const fixture = makeFixture({
      actionAdapterId,
      runtimeCode: v3Code,
      feeRate,
      includeFundingChildren: feeRate > 0n,
    });

    const uncached = testAmounts.map((a) => {
      const fresh = fixture.makeCompiler();
      const res = fresh.compileCycleExecution({
        edgeIds: fixture.edgeIds,
        amountInWeth: a.amountInWeth,
        amountIn: a.amountIn,
        sourceBlock: 26_676_192,
        sourceBlockHash: BLOCK_HASH_1,
        alreadyRotated: true,
        knownMaxFlashAmount: HUGE_MAX_FLASH,
        knownMaxFlashAmountWeth: HUGE_MAX_FLASH,
      });
      assert.ok(res, `${label}: uncached compile must succeed`);
      return res;
    });

    const batchCompiler = fixture.makeCompiler();
    fixture.resetBuildFundingRootCount();
    const batch = batchCompiler.compileCycleExecutionBatch({
      edgeIds: fixture.edgeIds,
      amounts: testAmounts,
      sourceBlock: 26_676_192,
      sourceBlockHash: BLOCK_HASH_1,
      knownMaxFlashAmount: HUGE_MAX_FLASH,
      knownMaxFlashAmountWeth: HUGE_MAX_FLASH,
    });
    assert.equal(batch.length, testAmounts.length);
    assert.equal(
      fixture.getBuildFundingRootCount(),
      testAmounts.length,
      `${label}: non-parametric batch must fall back to full compilation for every amount`,
    );

    for (let i = 0; i < testAmounts.length; i++) {
      assert.equal(
        batch[i]!.executeCalldataHex,
        uncached[i]!.executeCalldataHex,
        `${label}: corrupted bytes at amount=${testAmounts[i]!.amountIn}`,
      );
      assert.deepEqual(batch[i]!.plan, uncached[i]!.plan);
    }

    // Even if someone first calls with [1n, 2n] (where 5 bps fee rounds to 0!), feeRate guard must reject template!
    const smallPairCompiler = fixture.makeCompiler();
    const tmpl = smallPairCompiler.getCompiledParametricTemplate({
      edgeIds: fixture.edgeIds,
      sourceBlock: 26_676_192,
      sourceBlockHash: BLOCK_HASH_1,
      probeAmountIn: 1n,
      alreadyRotated: true,
      knownMaxFlashAmount: 2n,
      knownMaxFlashAmountWeth: 2n,
    });
    assert.equal(tmpl, null, `${label}: getCompiledParametricTemplate must fail closed and return null`);
  }
});

// ─── Part 2 Tests: Fast Native Signer & Submitter Integration ────

test("signEip1559TransactionFast and signFlashbotsAuthHeaderFast fall back cleanly for mock, subclass, and own-property-spied wallets", async () => {
  const realKey = "0x" + "11".repeat(32);
  const realWallet = new ethers.Wallet(realKey);
  const sampleTx: ethers.TransactionRequest = {
    type: 2,
    chainId: 1,
    nonce: 7,
    maxPriorityFeePerGas: 1_000_000_000n,
    maxFeePerGas: 30_000_000_000n,
    gasLimit: 250_000n,
    to: EXECUTOR,
    value: 0n,
    data: "0x12345678",
  };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendBundle", params: [] });

  let nativeTxCalls = 0;
  let nativeAuthCalls = 0;
  const fakeNativeSigner = createFastNativeSigner(() => ({
    fastSignEip1559Tx: () => {
      nativeTxCalls++;
      return { signedTxHex: "0x02deadbeef", txHashHex: "0x" + "aa".repeat(32) };
    },
    fastSignFlashbotsHeader: () => {
      nativeAuthCalls++;
      return "0x" + "bb".repeat(65);
    },
  }));

  // 1. Plain mock wallet object (like submission-evidence.ts / bounded-live-session.ts)
  let mockTxCalls = 0;
  let mockMsgCalls = 0;
  const mockWallet = {
    address: realWallet.address,
    privateKey: realKey,
    signTransaction: async () => {
      mockTxCalls++;
      return "0x02cafe";
    },
    signMessage: async () => {
      mockMsgCalls++;
      return "0xmock-sig";
    },
  } as unknown as ethers.Wallet;

  const mockTxRes = await fakeNativeSigner.signEip1559Transaction(mockWallet, sampleTx);
  assert.equal(mockTxRes.usedNative, false);
  assert.equal(mockTxRes.signedTx, "0x02cafe");
  assert.equal(mockTxRes.txHash, ethers.keccak256("0x02cafe"));
  assert.equal(mockTxCalls, 1);

  const mockAuthRes = await fakeNativeSigner.signFlashbotsAuthHeader(mockWallet, body);
  assert.equal(mockAuthRes.usedNative, false);
  assert.equal(mockAuthRes.headerValue, `${realWallet.address}:0xmock-sig`);
  assert.equal(mockMsgCalls, 1);
  assert.equal(nativeTxCalls, 0);
  assert.equal(nativeAuthCalls, 0);

  // 2. Subclass of ethers.Wallet overriding signTransaction / signMessage
  class OverriddenWallet extends ethers.Wallet {
    txOverrides = 0;
    msgOverrides = 0;
    override async signTransaction(_tx: ethers.TransactionRequest): Promise<string> {
      this.txOverrides++;
      return "0x02beef";
    }
    override async signMessage(_msg: string | Uint8Array): Promise<string> {
      this.msgOverrides++;
      return "0xsub-sig";
    }
  }
  const subWallet = new OverriddenWallet(realKey);
  const subTxRes = await fakeNativeSigner.signEip1559Transaction(subWallet, sampleTx);
  assert.equal(subTxRes.usedNative, false);
  assert.equal(subTxRes.signedTx, "0x02beef");
  assert.equal(subWallet.txOverrides, 1);

  const subAuthRes = await fakeNativeSigner.signFlashbotsAuthHeader(subWallet, body);
  assert.equal(subAuthRes.usedNative, false);
  assert.equal(subAuthRes.headerValue, `${subWallet.address}:0xsub-sig`);
  assert.equal(subWallet.msgOverrides, 1);
  assert.equal(nativeTxCalls, 0);
  assert.equal(nativeAuthCalls, 0);

  // 3. Real ethers.Wallet with monkey-patched own-property spies
  const spiedWallet = new ethers.Wallet(realKey);
  let ownTxSpy = 0;
  let ownMsgSpy = 0;
  spiedWallet.signTransaction = async () => {
    ownTxSpy++;
    return "0x02face";
  };
  spiedWallet.signMessage = async () => {
    ownMsgSpy++;
    return "0xown-sig";
  };
  const spyTxRes = await fakeNativeSigner.signEip1559Transaction(spiedWallet, sampleTx);
  assert.equal(spyTxRes.usedNative, false);
  assert.equal(spyTxRes.signedTx, "0x02face");
  assert.equal(ownTxSpy, 1);

  const spyAuthRes = await fakeNativeSigner.signFlashbotsAuthHeader(spiedWallet, body);
  assert.equal(spyAuthRes.usedNative, false);
  assert.equal(spyAuthRes.headerValue, `${spiedWallet.address}:0xown-sig`);
  assert.equal(ownMsgSpy, 1);
  assert.equal(nativeTxCalls, 0);
  assert.equal(nativeAuthCalls, 0);

  // 4. Non-eligible tx shapes (type != 2, non-empty accessList, SEARCHER_NATIVE_SIGNER=0) fall back cleanly
  const legacyRes = await fakeNativeSigner.signEip1559Transaction(realWallet, {
    type: 0,
    chainId: 1,
    nonce: 1,
    gasPrice: 10_000_000_000n,
    gasLimit: 21_000n,
    to: EXECUTOR,
    value: 0n,
    data: "0x",
  });
  assert.equal(legacyRes.usedNative, false);
  assert.equal(nativeTxCalls, 0);

  const accessListRes = await fakeNativeSigner.signEip1559Transaction(realWallet, {
    ...sampleTx,
    accessList: [{ address: EXECUTOR, storageKeys: ["0x" + "00".repeat(32)] }],
  });
  assert.equal(accessListRes.usedNative, false);
  assert.equal(nativeTxCalls, 0);

  const savedEnv = process.env.SEARCHER_NATIVE_SIGNER;
  try {
    process.env.SEARCHER_NATIVE_SIGNER = "0";
    assert.equal(fakeNativeSigner.isAvailable(), false);
    const disabledTx = await fakeNativeSigner.signEip1559Transaction(realWallet, sampleTx);
    assert.equal(disabledTx.usedNative, false);
    const disabledAuth = await fakeNativeSigner.signFlashbotsAuthHeader(realWallet, body);
    assert.equal(disabledAuth.usedNative, false);
    assert.equal(nativeTxCalls, 0);
    assert.equal(nativeAuthCalls, 0);
  } finally {
    if (savedEnv === undefined) delete process.env.SEARCHER_NATIVE_SIGNER;
    else process.env.SEARCHER_NATIVE_SIGNER = savedEnv;
  }
});

test("fast-native-signer marshals EIP-1559 inputs accurately and scrubs/falls back on native errors containing private keys", async () => {
  const realKey = "0x" + "3a".repeat(32);
  const realWallet = new ethers.Wallet(realKey);
  const sampleTx: ethers.TransactionRequest = {
    type: 2,
    chainId: 1,
    nonce: 42,
    maxPriorityFeePerGas: 2_500_000_000n,
    maxFeePerGas: 35_000_000_000n,
    gasLimit: 310_000n,
    to: EXECUTOR.toLowerCase(),
    value: 0n,
    data: "0xdeadbeef01020304",
  };
  const body = '{"jsonrpc":"2.0","id":1,"method":"eth_sendBundle","params":[]}';

  // Verify exact marshaling of input fields
  let capturedInput: FastSignEip1559TxInput | undefined;
  let capturedAuthArgs: [string, string] | undefined;
  const expectedSignedTx = await realWallet.signTransaction(sampleTx);
  const expectedTxHash = ethers.keccak256(expectedSignedTx);
  const expectedSig = await realWallet.signMessage(ethers.id(body));

  const marshalingSigner = createFastNativeSigner(() => ({
    fastSignEip1559Tx: (input) => {
      capturedInput = input;
      return { signedTxHex: expectedSignedTx, txHashHex: expectedTxHash };
    },
    fastSignFlashbotsHeader: (pk, b) => {
      capturedAuthArgs = [pk, b];
      return expectedSig;
    },
  }));
  assert.equal(marshalingSigner.isAvailable(), true);
  const txOut = await marshalingSigner.signEip1559Transaction(realWallet, sampleTx);
  assert.equal(txOut.usedNative, true);
  assert.equal(txOut.signedTx, expectedSignedTx);
  assert.equal(txOut.txHash, expectedTxHash);
  assert.deepEqual(capturedInput, {
    privateKeyHex: realKey,
    chainId: "1",
    nonce: "42",
    maxPriorityFeePerGas: "2500000000",
    maxFeePerGas: "35000000000",
    gasLimit: "310000",
    to: ethers.getAddress(EXECUTOR),
    value: "0",
    dataHex: "0xdeadbeef01020304",
  });

  const authOut = await marshalingSigner.signFlashbotsAuthHeader(realWallet, body);
  assert.equal(authOut.usedNative, true);
  assert.equal(authOut.headerValue, `${realWallet.address}:${expectedSig}`);
  assert.deepEqual(capturedAuthArgs, [realKey, body]);

  // Verify error fallback & zero key leakage when native addon throws with embedded privateKey
  const throwingSigner = createFastNativeSigner(() => ({
    fastSignEip1559Tx: () => {
      throw new Error(`native boom key=${realKey} bare=${realKey.slice(2)}`);
    },
    fastSignFlashbotsHeader: () => {
      throw new Error(`native auth boom ${realKey}`);
    },
  }));
  const fallbackTx = await throwingSigner.signEip1559Transaction(realWallet, sampleTx);
  assert.equal(fallbackTx.usedNative, false);
  assert.equal(fallbackTx.signedTx, expectedSignedTx);
  assert.equal(fallbackTx.txHash, expectedTxHash);

  const fallbackAuth = await throwingSigner.signFlashbotsAuthHeader(realWallet, body);
  assert.equal(fallbackAuth.usedNative, false);
  assert.equal(fallbackAuth.headerValue, `${realWallet.address}:${expectedSig}`);

  // Direct secret scrubbing check
  const scrubbed = scrubSecretFromMessage(
    `err with ${realKey} and ${realKey.slice(2).toUpperCase()} ok`,
    realKey,
  );
  assert.ok(!scrubbed.toLowerCase().includes(realKey.slice(2).toLowerCase()));
  assert.equal(scrubbed, "err with [REDACTED_KEY] and [REDACTED_KEY] ok");
});

test("submitter.ts end-to-end preserves beforeSend/signing semantics with real ethers.Wallet across buildSignedBackrunTx, sendBundleToBuilder, and cancelBundleAtBuilder", async () => {
  const wallet = new ethers.Wallet("0x" + "55".repeat(32));
  const built = await buildSignedBackrunTx({
    calldataHex: "0x09c5eabe",
    gasUsed: 120_000,
    wallet,
    botvmAddress: EXECUTOR,
    bribeWei: 1_000_000_000_000n,
    maxBaseFeePerGas: 1_000_000_000n,
    nonceOverride: 9,
    walletBalanceOverride: ethers.parseEther("2"),
    targetBlock: 26_676_193,
    submissionMode: "standalone",
  });
  const parsed = ethers.Transaction.from(built.signedBackrunTx);
  assert.equal(parsed.type, 2);
  assert.equal(parsed.from?.toLowerCase(), wallet.address.toLowerCase());
  assert.equal(parsed.to?.toLowerCase(), EXECUTOR.toLowerCase());
  assert.equal(parsed.nonce, 9);
  assert.equal(built.backrunTxHash, ethers.keccak256(built.signedBackrunTx));

  const authBuilder: BuilderEndpoint = {
    name: "flashbots",
    url: "https://relay.flashbots.net",
    authSigner: true,
    supportsCancel: true,
  };
  let beforeSendCalls = 0;
  let observedAuthHeader: string | undefined;
  let observedBody = "";
  const sendRes = await sendBundleToBuilder(
    authBuilder,
    { txs: [built.signedBackrunTx], blockNumber: "0x1970b61" },
    wallet,
    null,
    {
      txHash: built.backrunTxHash,
      submissionId: built.submissionId,
      targetBlock: 26_676_193,
      beforeSend: () => {
        beforeSendCalls++;
      },
      fetch: async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        observedAuthHeader = headers["X-Flashbots-Signature"];
        observedBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: "0x" + "cd".repeat(32) } }),
        );
      },
    },
  );
  assert.equal(sendRes.accepted, true);
  assert.ok(beforeSendCalls >= 2, `expected beforeSend guard before & after auth signing, got ${beforeSendCalls}`);
  const expectedSendHeader = `${wallet.address}:${await wallet.signMessage(ethers.id(observedBody))}`;
  assert.equal(observedAuthHeader, expectedSendHeader);

  let cancelAuthHeader: string | undefined;
  let cancelBody = "";
  const cancelOk = await cancelBundleAtBuilder(authBuilder, "uuid-1234", wallet, {
    txHash: built.backrunTxHash,
    targetBlock: 26_676_193,
    fetch: async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      cancelAuthHeader = headers["X-Flashbots-Signature"];
      cancelBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: true }));
    },
  });
  assert.equal(cancelOk, true);
  const expectedCancelHeader = `${wallet.address}:${await wallet.signMessage(ethers.id(cancelBody))}`;
  assert.equal(cancelAuthHeader, expectedCancelHeader);
});

test("native Rust secp256k1 fast signer matches ethers.Wallet 100% byte-for-byte across 10 random keys + leading-zero r/s edge cases", async () => {
  const nativeAvailable = isNativeFastSignerAvailable();
  if (!nativeAvailable) {
    // Native addon does not yet export fastSignEip1559Tx / fastSignFlashbotsHeader;
    // verify default exported helpers cleanly fall back with usedNative=false and exact ethers parity.
    const w = new ethers.Wallet("0x" + "77".repeat(32));
    const tx: ethers.TransactionRequest = {
      type: 2,
      chainId: 1,
      nonce: 3,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 20_000_000_000n,
      gasLimit: 150_000n,
      to: EXECUTOR,
      value: 0n,
      data: "0x09c5eabe",
    };
    const res = await signEip1559TransactionFast(w, tx);
    assert.equal(res.usedNative, false);
    assert.equal(res.signedTx, await w.signTransaction(tx));
    assert.equal(res.txHash, ethers.keccak256(res.signedTx));
    const body = '{"jsonrpc":"2.0","id":1,"method":"eth_sendBundle","params":[]}';
    const hdr = await signFlashbotsAuthHeaderFast(w, body);
    assert.equal(hdr.usedNative, false);
    assert.equal(hdr.headerValue, `${w.address}:${await w.signMessage(ethers.id(body))}`);
    return;
  }

  // Native addon IS available: verify 100% byte-for-byte identity across 10 random keys/nonces/calldatas
  for (let i = 0; i < 10; i++) {
    const pk = `0x${randomBytes(32).toString("hex")}`;
    const wallet = new ethers.Wallet(pk);
    const dataLen = i === 0 ? 0 : i * 37 + 4;
    const dataHex = dataLen === 0 ? "0x" : `0x${randomBytes(dataLen).toString("hex")}`;
    const tx: ethers.TransactionRequest = {
      type: 2,
      chainId: i % 2 === 0 ? 1 : 11155111,
      nonce: i === 0 ? 0 : i * 1337,
      maxPriorityFeePerGas: i === 0 ? 0n : BigInt(i) * 1_234_567_891n,
      maxFeePerGas: BigInt(i + 1) * 10_000_000_000n,
      gasLimit: 21_000n + BigInt(i) * 75_000n,
      to: ethers.getAddress(`0x${randomBytes(20).toString("hex")}`),
      value: i % 3 === 0 ? 0n : BigInt(i) * 10n ** 15n,
      data: dataHex,
    };

    const fastTx = await signEip1559TransactionFast(wallet, tx);
    const ethersTx = await wallet.signTransaction(tx);
    assert.equal(fastTx.usedNative, true, `case ${i} must use native fastSignEip1559Tx`);
    assert.equal(fastTx.signedTx, ethersTx, `case ${i} signedTx byte-for-byte mismatch`);
    assert.equal(fastTx.txHash, ethers.keccak256(ethersTx), `case ${i} txHash mismatch`);

    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: i + 1,
      method: "eth_sendBundle",
      params: [{ txs: [fastTx.signedTx], blockNumber: `0x${(26_676_192 + i).toString(16)}` }],
    });
    const fastHeader = await signFlashbotsAuthHeaderFast(wallet, body);
    const ethersHeader = `${wallet.address}:${await wallet.signMessage(ethers.id(body))}`;
    assert.equal(fastHeader.usedNative, true, `case ${i} must use native fastSignFlashbotsHeader`);
    assert.equal(fastHeader.headerValue, ethersHeader, `case ${i} Flashbots header mismatch`);
  }

  // Explicitly test zero-byte leading `r` and leading `s` RLP trimming edge cases!
  const edgeWallet = new ethers.Wallet("0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
  let sawLeadingZeroR = false;
  let sawLeadingZeroS = false;
  for (let nonce = 0; nonce < 2000 && (!sawLeadingZeroR || !sawLeadingZeroS); nonce++) {
    const tx: ethers.TransactionRequest = {
      type: 2,
      chainId: 1,
      nonce,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 20_000_000_000n,
      gasLimit: 250_000n,
      to: EXECUTOR,
      value: 0n,
      data: "0x09c5eabe",
    };
    const fastTx = await signEip1559TransactionFast(edgeWallet, tx);
    assert.equal(fastTx.usedNative, true);
    const parsed = ethers.Transaction.from(fastTx.signedTx);
    const sig = parsed.signature!;
    const rLeadingZero = sig.r.startsWith("0x00");
    const sLeadingZero = sig.s.startsWith("0x00");
    if (rLeadingZero || sLeadingZero) {
      const ethersTx = await edgeWallet.signTransaction(tx);
      assert.equal(fastTx.signedTx, ethersTx, `leading-zero r/s mismatch at nonce=${nonce}`);
      assert.equal(fastTx.txHash, ethers.keccak256(ethersTx), `leading-zero r/s hash mismatch at nonce=${nonce}`);
      if (rLeadingZero) sawLeadingZeroR = true;
      if (sLeadingZero) sawLeadingZeroS = true;
    }
  }
  assert.ok(sawLeadingZeroR, "expected to exercise leading-zero r byte RLP trimming");
  assert.ok(sawLeadingZeroS, "expected to exercise leading-zero s byte RLP trimming");
});

test("A-P0-3: verifyNativeSignerArtifact pins binary + sources and fails closed on stale or tampered files", () => {
  const realRoot = fileURLToPath(new URL("../../../rust-enumerator/", import.meta.url));
  const verified = verifyNativeSignerArtifact(realRoot);
  assert.match(verified.sourceSha256, /^[0-9a-f]{64}$/);
  assert.match(verified.binarySha256, /^[0-9a-f]{64}$/);

  const tempDir = mkdtempSync(join(tmpdir(), "fast-signer-pin-"));
  try {
    for (const file of [
      "Cargo.toml",
      "Cargo.lock",
      "build.rs",
      "blockscan_enumerator.node",
      "blockscan_enumerator.build.json",
    ]) {
      cpSync(join(realRoot, file), join(tempDir, file));
    }
    cpSync(join(realRoot, "src"), join(tempDir, "src"), { recursive: true });

    // Clean copy passes
    assert.deepEqual(verifyNativeSignerArtifact(tempDir), verified);

    // Tamper src/fast_sign.rs -> MUST fail closed
    writeFileSync(join(tempDir, "src", "fast_sign.rs"), "// tampered\n");
    assert.throws(
      () => verifyNativeSignerArtifact(tempDir),
      /stale or incompatible/,
      "modified Rust source must fail verifyNativeSignerArtifact",
    );

    // Restore src/fast_sign.rs, tamper binary -> MUST fail closed
    cpSync(join(realRoot, "src", "fast_sign.rs"), join(tempDir, "src", "fast_sign.rs"));
    assert.deepEqual(verifyNativeSignerArtifact(tempDir), verified);
    writeFileSync(join(tempDir, "blockscan_enumerator.node"), Buffer.from("not-a-valid-addon"));
    assert.throws(
      () => verifyNativeSignerArtifact(tempDir),
      /stale or incompatible/,
      "tampered native .node binary must fail verifyNativeSignerArtifact",
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
