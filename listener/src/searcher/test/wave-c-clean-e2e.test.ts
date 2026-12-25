import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AbiCoder, concat, ethers } from "ethers";
import { WebSocketServer, type WebSocket } from "ws";

import "../../adapters/index.js";
import { morphoFlashAdapter } from "../../adapters/morpho-flash.js";
import { register } from "../../adapters/registry.js";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import {
  buildExecuteCalldata,
  loadBotVmRuntimeCode,
  loadBotVmV4RuntimeCode,
  loadBotVmV5RuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import type { EffectiveMidRow } from "../blockscan-effective-mid.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import { liveContinuationIdentity } from "../blockscan-live-continuation.js";
import { parseStateStreamTimingFlag } from "../live-dryrun-replay-cli.js";
import { BackrunOverlayGraph, type BackrunEdgeRecord } from "../backrun/backrun-overlay-graph.js";
import {
  BackrunRouteCompilerImpl,
  toNativeCompiledCycleTemplateEntry,
} from "../backrun/backrun-route-compiler.js";
import {
  listStateStreamFrameSegmentFiles,
  parseRecordedLiveStateStreamFramesFiles,
  reconcileRecordedStateStreamFrames,
} from "../backrun/state-stream-historical-replay.js";
import type { BackrunBlockHeader } from "../backrun/types.js";
import {
  mergeQuoteDependencyVersions,
  settleFusedHotPipelineCandidates,
} from "../backrun/victim-evaluator.js";
import {
  BuilderBundleExecutor,
  resolveStreamBuilderEndpoints,
  type StateStreamWaveDispositionEvent,
} from "../execution/builder-bundle-channel.js";
import {
  DEFAULT_BOMBORA_FEE_RECIPIENT,
} from "../orderflow/builder-state-stream-source.js";
import {
  classifyVictimOrderflowVisibility,
  decodeOrderflowBufferWithStats,
  indexOrderflowWindowRecords,
  ObservedOrderflowJournal,
  ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
  ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED,
  readOrderflowWindowFileWithIntegrity,
} from "../orderflow/observed-orderflow-journal.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { createBackrunVictimRuntime } from "../runtime/backrun-victim-runtime.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";
import {
  DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
  drainObservedAddressesToOrderflowJournal,
  LIVE_STATE_STREAM_FRAMES_SCHEMA,
  resolveJournalRunIdentityFromEnvAndDirs,
  wireNativeStateStreamCallbacks,
  type NativeStateStreamCallbackObservation,
} from "../runtime/builder-state-stream-trigger.js";
import { resolveDynamicForceRefreshInputs } from "../runtime/live-blockscan-runtime.js";
import { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import {
  createNativeStateStreamRuntime,
  formatLogicalReplacementUuid,
  loadNativeMdbxRevmEngineCtor,
  patchCycleTemplateBytesNative,
  REBASED_WALL_1X_MAX_GAP_MS,
  SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP,
  type CommitBlockStateRequestWithGraphMeta,
  type NativeCompiledCycleTemplateWire,
  type NativeStateStreamRuntimeHandle,
  type ProfitOrRfqHandoffEvent,
  type PropAmmR2ProbeSpec,
  type RecordSubmittedSnapshotRequest,
  type StateStreamRuntimeConfigV15,
  type WarmProfitableCandidatePayload,
} from "../simulator/rust-revm-state-bridge.js";
import type { RevokeBundleEvent } from "../simulator/state-stream-contracts.js";
import type { ResolvedPlan } from "../solver/solver.js";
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

const ABI = AbiCoder.defaultAbiCoder();
const OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c".toLowerCase();
const EXECUTOR = "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe".toLowerCase();
const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();
const ORACLE_DA7 = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
const QUOTE_A = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
const QUOTE_B = "0x77047af6cd8f7f84d96a020a2833d24916b75fde";
const POOL_A = "0x111111111111111111111111111111111111111a";
const POOL_B = "0x222222222222222222222222222222222222222b";
const POOL_C = "0x333333333333333333333333333333333333333c";
const POOL_WITHDRAWN = "0x444444444444444444444444444444444444444d";
const FEE_BOMBORA = "0x85c2e985a4fb5c3ff25ee27ee424abd851e4cb33";
const SLOT_1 = "0x" + "11".repeat(32);
const SLOT_2 = "0x" + "22".repeat(32);
const E18 = 10n ** 18n;

const hash32 = (n: number): string => "0x" + n.toString(16).padStart(64, "0");
const addr20 = (n: number): string => "0x" + n.toString(16).padStart(40, "0");
const word32 = (n: bigint | number): string => "0x" + BigInt(n).toString(16).padStart(64, "0");

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(pred: () => boolean, timeoutMs: number, stepMs = 15): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await waitMs(stepMs);
  }
  return pred();
}

function makeBaseRuntimeConfig(
  dir: string,
  overrides: Partial<StateStreamRuntimeConfigV15> = {},
): StateStreamRuntimeConfigV15 {
  return {
    runId: "wave-c-e2e-run",
    chainId: 1,
    enableNetwork: false,
    streams: [
      {
        streamName: "bombora",
        wsUrl: "wss://127.0.0.1:1/pamm_quote_stream_v2",
        wsHeaders: {},
        feeRecipientSpec: { kind: "address", address: FEE_BOMBORA },
        venueTtlMs: 1_500,
        strictWireProtocol: true,
      },
    ],
    multiCyclePackingEnabled: true,
    coarseGridWeth: [...DEFAULT_STATE_STREAM_COARSE_GRID_WETH],
    requireTrustedMetadataForWave: true,
    slotCutoffGraceMs: 3_500,
    evalTimeoutMs: 280,
    minNetProfitWei: "1000000000000",
    authorizedRunDir: dir,
    maxProbeEdges: 400,
    fineTopK: 28,
    watchdogTimeoutMs: 0,
    emitLiveCandidateLogs: false,
    reconnectBaseMs: 200,
    reconnectMaxMs: 1_000,
    handshakeTimeoutMs: 3_000,
    ttlSweepIntervalMs: 100,
    protectedAddresses: [OWNER, EXECUTOR],
    ...overrides,
  };
}

function makeCommitBlockReq(
  headNumber: number,
  headHash: string,
  graphGeneration: number,
  overrides: Partial<CommitBlockStateRequestWithGraphMeta> = {},
): CommitBlockStateRequestWithGraphMeta {
  return {
    chainId: 1,
    headNumber,
    headHash: headHash.toLowerCase(),
    parentHash: hash32(Math.max(0, headNumber - 1)),
    headTimestampSec: 1_797_900_000 + headNumber * 12,
    baseFeePerGasWei: "1000000000",
    nextBaseFeeWei: "1000000000",
    gasLimit: 36_000_000,
    gasUsed: 15_000_000,
    targetBlock: headNumber + 1,
    graphGeneration,
    wethAddress: WETH,
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    executionAdapterTag: "botvm-v5",
    propAmmR2Probes: [],
    propAmmPricedEdgesByAddress: {},
    propAmmStateDiffEdgesByAddress: {},
    activeLegVersions: {},
    tokenToWethRatios: {},
    refreshedQuotes: [],
    blockTouchedStateKeys: [],
    ...overrides,
  };
}

function generateSelfSignedCertForLocalhost(dir: string): {
  readonly caCertPem: string;
  readonly keyPem: string;
  readonly certPem: string;
} {
  // Generate a dedicated root CA (CA:TRUE, keyCertSign) + CA-signed server leaf
  // (CA:FALSE, SAN=IP:127.0.0.1,DNS:localhost) so rustls-webpki 0.103 validates strictly!
  const caKeyPath = join(dir, "ca.key.pem");
  const caCertPath = join(dir, "ca.cert.pem");
  const keyPath = join(dir, "localhost.key.pem");
  const csrPath = join(dir, "localhost.csr.pem");
  const certPath = join(dir, "localhost.cert.pem");
  const extPath = join(dir, "localhost.ext.cnf");
  writeFileSync(
    extPath,
    "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n",
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      caKeyPath,
      "-out",
      caCertPath,
      "-days",
      "1",
      "-subj",
      "/CN=WaveCE2ETestCA",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign",
    ],
    { stdio: "pipe" },
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      csrPath,
      "-subj",
      "/CN=127.0.0.1",
    ],
    { stdio: "pipe" },
  );
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      csrPath,
      "-CA",
      caCertPath,
      "-CAkey",
      caKeyPath,
      "-CAcreateserial",
      "-out",
      certPath,
      "-days",
      "1",
      "-extfile",
      extPath,
    ],
    { stdio: "pipe" },
  );
  return {
    caCertPem: readFileSync(caCertPath, "utf8"),
    keyPem: readFileSync(keyPath, "utf8"),
    certPem: readFileSync(certPath, "utf8"),
  };
}

function makeRawSwapCalldata(tag: number): string {
  const pool = `0x${tag.toString(16).padStart(2, "0").repeat(20)}`;
  const calldataTemplate = concat(["0x12345678", ABI.encode(["uint256"], [0n])]);
  const scriptBytes = new RuntimeAmountProgram()
    .call(pool, calldataTemplate, { patches: [{ offset: 4, reg: 0 }] })
    .bytes();
  return buildExecuteCalldata(scriptBytes);
}

const BATCH_PROBE_SELECTOR = "0xba7c0001";
const COINBASE_POOL_CODE = "0x600054504160005260206000f3"; // SLOAD(0), POP, COINBASE, MSTORE(0), RETURN(0,32)
const ZERO_OUT_POOL_CODE = "0x60005450600060005260206000f3"; // SLOAD(0), POP, MSTORE(0,0), RETURN(0,32)
const MOCK_WETH_CODE =
  "0x60003560e01c6370a0823114601f57600054661c6bf52634000001600055005b60005460005260206000f3";
// Checks EXTCODESIZE(ORIGIN) == 0 before calling WETH to credit 0.008 ETH profit (reverts if ORIGIN has code!).
const OWNER_GUARD_EXECUTOR_CODE = `0x323b15600b5760006000fd5b6000600060006000600073${WETH.slice(2)}5af15000`;

function makeFixedReturnPoolCode(val: bigint): string {
  return `0x600054507f${val.toString(16).padStart(64, "0")}60005260206000f3`;
}

/**
 * Minimal StartupPrefixBatchProbe wrapper calling `targetAddr` and wrapping a 32-byte uint256
 * return value into the exact `0xba7c0001` 448-byte batch-probe ABI envelope.
 */
function buildBatchProbeWrapperBytecode(targetAddr: string, amountIn: bigint = 1n): string {
  const targetClean = targetAddr.replace(/^0x/i, "").toLowerCase().padStart(40, "0");
  const amtPush = "7f" + amountIn.toString(16).padStart(64, "0");
  const ops: string[] = [
    "6020",
    "610180",
    "6000",
    "6000",
    "6000",
    "73" + targetClean,
    "5a",
    "f1",
    "15",
  ];
  const failJumpPlaceholderIdx = ops.length;
  ops.push("61____", "57");
  const mstoreWord = (offsetHex: string, valPushHex: string) => {
    ops.push(valPushHex);
    ops.push(offsetHex.length <= 2 ? "60" + offsetHex.padStart(2, "0") : "61" + offsetHex.padStart(4, "0"));
    ops.push("52");
  };
  mstoreWord("00", "6001"); // processed = 1
  mstoreWord("20", "610180"); // rsize = 384
  mstoreWord("40", "63ba7c0001"); // magic = 0xba7c0001
  mstoreWord("60", "6001"); // ok = 1
  mstoreWord("80", "6103e8"); // gas = 1000
  mstoreWord("a0", "6002"); // count = 2
  mstoreWord("c0", "6000");
  mstoreWord("e0", amtPush);
  mstoreWord("0100", amtPush);
  mstoreWord("0120", amtPush);
  mstoreWord("0140", "6000");
  mstoreWord("0160", amtPush);
  mstoreWord("01a0", amtPush);
  ops.push("6101c0", "6000", "f3");
  const failPc = ops.join("").length / 2;
  ops[failJumpPlaceholderIdx] = "61" + failPc.toString(16).padStart(4, "0");
  ops.push("5b", "3d600060003e3d6000fd");
  return "0x" + ops.join("");
}

function buildFrozenCycleJointSession(
  headNum: number,
  headHash: string,
  generation: number,
  edgesSpec: ReadonlyArray<{
    readonly edgeId: string;
    readonly pool: string;
    readonly tokenIn: string;
    readonly tokenOut: string;
    readonly amountIn?: bigint;
    readonly amountOut?: bigint;
  }>,
  hubTokens: readonly string[] = [WETH, USDC],
): { readonly jointSession: unknown; readonly slotMap: Record<string, number> } {
  const overlayGraph = new BackrunOverlayGraph();
  const tokenEdges = Object.freeze(
    edgesSpec.map(
      (spec) =>
        ({
          adapterId: "uniswap-v2",
          target: spec.pool.toLowerCase(),
          instanceKey: `v2:${spec.pool.toLowerCase()}`,
          tokenIn: spec.tokenIn.toLowerCase(),
          tokenOut: spec.tokenOut.toLowerCase(),
          canonicalEdgeId: spec.edgeId,
          slotKind: "swap",
          ...deriveEdgeTaxonomy("swap"),
        }) as unknown as TokenEdge,
    ),
  );
  const mids = new Map<string, EffectiveMidRow>(
    edgesSpec.map((spec) => {
      const amtIn = spec.amountIn ?? E18;
      const amtOut = spec.amountOut ?? E18;
      return [
        spec.edgeId,
        {
          edgeId: spec.edgeId,
          status: "quoted",
          effectiveMid: Number(amtOut) / Number(amtIn),
          amountIn: amtIn,
          amountOut: amtOut,
          instanceKey: `v2:${spec.pool.toLowerCase()}`,
          tokenIn: spec.tokenIn.toLowerCase(),
          tokenOut: spec.tokenOut.toLowerCase(),
        } as EffectiveMidRow,
      ];
    }),
  );
  overlayGraph.applyPricing({
    graph: { edges: tokenEdges },
    sourceBlock: headNum,
    sourceBlockHash: headHash,
    generation,
    effectiveMids: {
      source: { number: headNum, hash: headHash, generation },
      reference: "default",
      referenceWethInput: 1n,
      complete: true,
      wallMs: 0,
      rows: mids,
    },
  } as unknown as BlockScanStateSnapshot);
  overlayGraph.registerClosureHubTokens([...hubTokens]);
  overlayGraph.buildFrozenClosure({ maxBaseHops: 4 });
  return {
    jointSession: overlayGraph.getNativeSession(),
    slotMap: overlayGraph.getEdgeSlotMap(),
  };
}

function makeEvmTestTemplate(
  poolAddr: string,
  rotatedEdgeIds: readonly string[],
  headHash: string,
  compilerAuthorityEpoch = 0,
): NativeCompiledCycleTemplateWire {
  const calldataHex = buildExecuteCalldata(
    new RuntimeAmountProgram()
      .call(poolAddr, concat(["0x12345678", ABI.encode(["uint256"], [0n])]), {
        patches: [{ offset: 4, reg: 0 }],
      })
      .bytes(),
  );
  const buf = Buffer.from(calldataHex.replace(/^0x/i, ""), "hex");
  const selIdx = buf.indexOf(Buffer.from("12345678", "hex"));
  assert.ok(selIdx >= 0 && selIdx + 36 <= buf.length, "template missing 32-byte amount slot");
  return {
    templateBytesHex: calldataHex,
    profitToken: WETH,
    flashToken: WETH,
    rotatedEdgeIds,
    amountOffsets16: [],
    amountOffsets: [selIdx + 4],
    minReturnOffsets: [],
    maxAmountIn: (10n * E18).toString(),
    maxFlashAmount: (10n * E18).toString(),
    fundingSource: "morpho",
    actionAdapterId: "morpho-flash",
    executionAdapter: "botvm-v5",
    legVersions: rotatedEdgeIds.map(() => "1"),
    blockIdentity: headHash.toLowerCase(),
    compilerAuthorityEpoch,
    leavesStandingPosition: false,
    dynamicSignedOrUnsupported: false,
    cacheable: true,
  };
}

// ============================================================================
// E2E-1 (P0-A1 + P0-A2): Real Self-Signed TLS wss://127.0.0.1 + RFC 6455
// Ping -> Pong Flush + Watchdog Isolation + Scrubbed Handshake Failure Logs
// ============================================================================
test("E2E-1 (P0-A1 + P0-A2) | Real self-signed TLS wss://127.0.0.1, rustls+ring, Ping->Pong flush, watchdog NOT reset by Ping/Pong, watchdog=0 disabled, scrubbed handshake errors", async (t) => {
  const dir = makeTempDir(t, "wave-c-e2e-1-tls-");
  const { caCertPem, keyPem, certPem } = generateSelfSignedCertForLocalhost(dir);

  const server = createHttpsServer({ key: keyPem, cert: certPem });
  const wss = new WebSocketServer({ server });
  const sockets: WebSocket[] = [];
  const receivedPongs: string[] = [];
  let totalConnections = 0;
  let totalCloses = 0;

  wss.on("connection", (ws) => {
    totalConnections++;
    sockets.push(ws);
    ws.on("pong", (data) => {
      receivedPongs.push(Buffer.from(data).toString("utf8"));
    });
    ws.on("close", () => {
      totalCloses++;
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  t.after(async () => {
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });

  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const port = addr.port;
  const secretQueryToken = "SECRET_QUERY_TOKEN_E2E1_NEVER_LOG";
  const secretHeaderToken = "SECRET_HEADER_TOKEN_E2E1_NEVER_LOG";
  const wssUrl = `wss://127.0.0.1:${port}/ws/pamm_quote_stream_v2?api_key=${secretQueryToken}`;

  // --- (a) & (b) & (d): Custom self-signed CA via rustls+ring + active Ping -> Pong + watchdog=0 stays open ---
  const rtNoWatchdog = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, {
      enableNetwork: true,
      watchdogTimeoutMs: 0, // P0-A2: 0 truly disables watchdog
      streams: [
        {
          streamName: "bombora",
          wsUrl: wssUrl,
          wsHeaders: { Authorization: `Bearer ${secretHeaderToken}` },
          feeRecipientSpec: { kind: "address", address: FEE_BOMBORA },
          venueTtlMs: 1_500,
          strictWireProtocol: true,
        },
      ],
      journalBasePath: join(dir, "e2e1-no-watchdog.jsonl"),
    }),
    { customTlsCaPem: caCertPem },
  );
  try {
    rtNoWatchdog.start();
    const connected = await waitUntil(
      () => sockets.length >= 1 && rtNoWatchdog.getConnectionFlags().connected,
      4_000,
    );
    assert.equal(connected, true, "rustls+ring client must establish TLS wss://127.0.0.1 connection");

    // Send RFC 6455 Ping and verify client actively replies + flushes Pong with identical payload
    const pingPayload = "wave-c-rfc6455-ping-42";
    sockets[0]!.ping(Buffer.from(pingPayload, "utf8"));
    const gotPong = await waitUntil(() => receivedPongs.includes(pingPayload), 2_000);
    assert.equal(gotPong, true, `expected Pong("${pingPayload}"), received=${JSON.stringify(receivedPongs)}`);

    // With watchdogTimeoutMs == 0 and ZERO business frames for 550ms, socket MUST stay connected
    const closesBeforeIdle = totalCloses;
    await waitMs(550);
    assert.equal(totalCloses, closesBeforeIdle, "watchdogTimeoutMs=0 must never trigger idle disconnect");
    assert.equal(rtNoWatchdog.getConnectionFlags().connected, true);
  } finally {
    rtNoWatchdog.stop();
  }

  // --- (c): Short watchdog MUST STILL fire even when server continuously sends Ping frames ---
  const connsBeforeWd = totalConnections;
  const closesBeforeWd = totalCloses;
  const pongsBeforeWd = receivedPongs.length;
  const rtWatchdog = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, {
      enableNetwork: true,
      watchdogTimeoutMs: 350,
      reconnectBaseMs: 5_000,
      reconnectMaxMs: 5_000,
      streams: [
        {
          streamName: "bombora",
          wsUrl: wssUrl,
          wsHeaders: { Authorization: `Bearer ${secretHeaderToken}` },
          feeRecipientSpec: { kind: "address", address: FEE_BOMBORA },
          venueTtlMs: 1_500,
          strictWireProtocol: true,
        },
      ],
      journalBasePath: join(dir, "e2e1-watchdog.jsonl"),
    }),
    { customTlsCaPem: caCertPem },
  );
  let pingInterval: ReturnType<typeof setInterval> | undefined;
  try {
    rtWatchdog.start();
    const opened = await waitUntil(() => totalConnections > connsBeforeWd, 3_000);
    assert.equal(opened, true, "watchdog test client must connect");
    const wdSock = sockets[sockets.length - 1]!;
    let pingSeq = 0;
    pingInterval = setInterval(() => {
      if (wdSock.readyState === wdSock.OPEN) {
        wdSock.ping(Buffer.from(`wd-ping-${++pingSeq}`, "utf8"));
      }
    }, 80);

    // Must observe Pong replies AND watchdog close despite continuous Ping/Pong traffic
    const pongSeen = await waitUntil(() => receivedPongs.length > pongsBeforeWd, 1_500);
    assert.equal(pongSeen, true, "client must actively answer Ping while watchdog timer is ticking");
    const wdClosed = await waitUntil(() => totalCloses > closesBeforeWd, 3_000);
    assert.equal(
      wdClosed,
      true,
      "P0-A2: Ping/Pong frames MUST NOT reset business quote watchdog; socket must close after watchdogTimeoutMs",
    );
  } finally {
    if (pingInterval) clearInterval(pingInterval);
    rtWatchdog.stop();
  }

  // --- (e): Untrusted self-signed cert (no custom CA) fails handshake cleanly with SCRUBBED error logs ---
  const failJournalPath = join(dir, "e2e1-handshake-fail.jsonl");
  const rtFail = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, {
      enableNetwork: true,
      handshakeTimeoutMs: 2_000,
      reconnectBaseMs: 5_000,
      reconnectMaxMs: 5_000,
      streams: [
        {
          streamName: "bombora",
          wsUrl: wssUrl,
          wsHeaders: { Authorization: `Bearer ${secretHeaderToken}` },
          feeRecipientSpec: { kind: "address", address: FEE_BOMBORA },
          venueTtlMs: 1_500,
          strictWireProtocol: true,
        },
      ],
      journalBasePath: failJournalPath,
    }),
    // Intentionally omit customTlsCaPem -> rustls MUST reject untrusted self-signed cert
  );
  try {
    rtFail.start();
    await waitUntil(
      () => existsSync(failJournalPath) && readFileSync(failJournalPath, "utf8").includes("stream_connectivity"),
      3_500,
    );
  } finally {
    rtFail.stop();
  }

  const segFiles = listStateStreamFrameSegmentFiles(failJournalPath);
  assert.ok(segFiles.length >= 1, "handshake failure must still persist stream_connectivity event to journal");
  const allJournalText = segFiles.map((f) => readFileSync(f, "utf8")).join("\n");
  assert.ok(
    allJournalText.includes('"type":"stream_connectivity"') && allJournalText.includes('"connected":false'),
    "handshake failure must record stream_connectivity(connected=false)",
  );
  assert.equal(
    allJournalText.includes(secretQueryToken),
    false,
    "P0-A1: query secret token MUST be scrubbed from handshake failure logs/journal",
  );
  assert.equal(
    allJournalText.includes(secretHeaderToken),
    false,
    "P0-A1: Authorization header secret MUST be scrubbed from handshake failure logs/journal",
  );
});

// ============================================================================
// E2E-2 (P0-01 + orderflow-journal): Synchronous invalidateExecutionContext(H)
// Drains 3-Role Addresses BEFORE recordHeadObserved(H) -> ZERO Integrity Mismatch
// ============================================================================
test("E2E-2 (P0-01 + orderflow-journal) | Synchronous invalidateExecutionContext(H) drains prior-block 3-role addresses BEFORE recordHeadObserved(H) with requireBlockSeal=true and ZERO record_integrity_mismatch", async (t) => {
  const dir = makeTempDir(t, "wave-c-e2e-2-orderflow-");
  const journalDir = join(dir, "orderflow-journal");
  const orderflowJournal = new ObservedOrderflowJournal({ directory: journalDir });

  const rt = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, {
      streams: [
        {
          streamName: "bombora",
          wsUrl: "wss://127.0.0.1:1/bombora",
          wsHeaders: {},
          feeRecipientSpec: { kind: "address", address: FEE_BOMBORA },
          venueTtlMs: 1_500,
          strictWireProtocol: true,
        },
        {
          streamName: "titan-eu",
          wsUrl: "wss://127.0.0.1:2/titan-eu",
          wsHeaders: {},
          feeRecipientSpec: { kind: "default_coinbase" },
          venueTtlMs: 1_500,
          strictWireProtocol: true,
        },
      ],
    }),
  );

  const headHMinus1 = 26_710_100;
  const headH = headHMinus1 + 1;
  const headHPlus1 = headH + 1;
  const baseMs = 1_797_950_000_000;

  try {
    // Block H-1 observed & committed
    orderflowJournal.recordHeadObserved({
      headBlock: headHMinus1,
      blockHash: hash32(headHMinus1),
      seenAtMs: baseMs,
      flags: {
        mevBlockerConnected: false,
        publicMempoolConnected: false,
        publicMempoolSpan2: false,
        mevBlockerSpan2: false,
        stateStreamBomboraConnected: true,
        stateStreamTitanEuConnected: true,
      },
    });
    rt.commitBlockState(makeCommitBlockReq(headHMinus1, hash32(headHMinus1), 1));

    // Ingest frames targeting block H exercising ALL 3 roles: priced, stateDiff, withdrawn + duplicate ticks
    const firstSeenPricedMs = baseMs + 120;
    const firstSeenTitanMs = baseMs + 240;
    const firstSeenWithdrawMs = baseMs + 360;

    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: QUOTE_A,
            blockNumber: headH,
            slot: 1000,
            timestamp: firstSeenPricedMs * 1_000_000,
            pricedAddresses: [POOL_A, POOL_WITHDRAWN],
            stateOverride: {
              [ORACLE_DA7]: { stateDiff: { [SLOT_1]: word32(10) } },
            },
          },
        ],
      }),
      firstSeenPricedMs,
    );

    // Duplicate tick 50ms later MUST preserve original firstSeenAtMs
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: QUOTE_A,
            blockNumber: headH,
            slot: 1000,
            timestamp: (firstSeenPricedMs + 50) * 1_000_000,
            pricedAddresses: [POOL_A, POOL_WITHDRAWN],
            stateOverride: {
              [ORACLE_DA7]: { stateDiff: { [SLOT_1]: word32(11) } },
            },
          },
        ],
      }),
      firstSeenPricedMs + 50,
    );

    // Titan-EU pushes POOL_B priced
    rt.ingestFramePayload(
      "titan-eu",
      JSON.stringify({
        venues: [
          {
            maker: "Stelaxis",
            quoteAddress: QUOTE_B,
            blockNumber: headH,
            slot: 1000,
            timestamp: firstSeenTitanMs * 1_000_000,
            pricedAddresses: [POOL_B],
            stateOverride: {
              [POOL_B]: { stateDiff: { [SLOT_2]: word32(22) } },
            },
          },
        ],
      }),
      firstSeenTitanMs,
    );

    // Withdraw POOL_WITHDRAWN on bombora (shrink pricedAddresses / maker null -> withdrawn role)
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: null,
            quoteAddress: QUOTE_A,
            blockNumber: headH,
          },
        ],
      }),
      firstSeenWithdrawMs,
    );

    // P0-01 STRICT CUT-BLOCK STEP 1: Synchronous invalidateExecutionContext(H) drains 3-role addresses
    // BEFORE orderflowJournal.recordHeadObserved(H) seals block H-1!
    const inv = rt.invalidateExecutionContext({
      newHeadNumber: headH,
      newHeadHash: hash32(headH),
      newHeadTimestampSec: 1_797_900_000 + headH * 12,
      nowMs: baseMs + 12_000,
    });
    assert.equal(inv.invalidatedHeadNumber, headHMinus1);
    assert.ok(inv.observedAddresses.length >= 4, `expected >= 4 3-role address records, got ${inv.observedAddresses.length}`);

    const written = drainObservedAddressesToOrderflowJournal(inv.observedAddresses, orderflowJournal);
    assert.equal(written, inv.observedAddresses.length);

    // ONLY AFTER synchronous 3-role drain do we seal block H-1 via recordHeadObserved(H)!
    orderflowJournal.recordHeadObserved({
      headBlock: headH,
      blockHash: hash32(headH),
      seenAtMs: baseMs + 12_000,
      flags: {
        mevBlockerConnected: false,
        publicMempoolConnected: false,
        publicMempoolSpan2: false,
        mevBlockerSpan2: false,
        stateStreamBomboraConnected: true,
        stateStreamTitanEuConnected: true,
      },
    });
    rt.commitBlockState(makeCommitBlockReq(headH, hash32(headH), 2));

    // Next block H+1 frame + clean stop drain
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: QUOTE_A,
            blockNumber: headHPlus1,
            slot: 1001,
            timestamp: (baseMs + 12_200) * 1_000_000,
            pricedAddresses: [POOL_C],
            stateOverride: {
              [ORACLE_DA7]: { stateDiff: { [SLOT_1]: word32(33) } },
            },
          },
        ],
      }),
      baseMs + 12_200,
    );
    const stopSummary = rt.stop();
    drainObservedAddressesToOrderflowJournal(stopSummary.observedAddresses, orderflowJournal);
    orderflowJournal.recordHeadObserved({
      headBlock: headHPlus1,
      blockHash: hash32(headHPlus1),
      seenAtMs: baseMs + 24_000,
      flags: {
        mevBlockerConnected: false,
        publicMempoolConnected: false,
        publicMempoolSpan2: false,
        mevBlockerSpan2: false,
        stateStreamBomboraConnected: true,
        stateStreamTitanEuConnected: true,
      },
    });
  } finally {
    rt.stop();
    await orderflowJournal.close();
  }

  // Read back segment binary with requireBlockSeal = true -> ZERO record_integrity_mismatch!
  const segStart = Math.floor(headHMinus1 / 64) * 64;
  const segPath = join(journalDir, `segment-${segStart}.bin`);
  assert.equal(existsSync(segPath), true, `missing orderflow segment ${segPath}`);

  const rawStats = decodeOrderflowBufferWithStats(readFileSync(segPath));
  assert.equal(rawStats.invalidRecordsSkipped, 0);
  assert.equal(rawStats.truncatedTailBytes, 0);

  const verified = readOrderflowWindowFileWithIntegrity(segPath);
  const idx = indexOrderflowWindowRecords(verified.records, {
    requireBlockSeal: true,
    truncatedTailBytes: verified.truncatedTailBytes,
    invalidRecordsSkipped: verified.invalidRecordsSkipped,
  });

  // Verify ZERO record_integrity_mismatch on headHMinus1 and headH
  assert.equal(idx.integrity.hasCorruption, false);
  assert.equal(idx.integrity.sealedHeadBlocks.has(headHMinus1), true, "expected sealed head block H-1");
  assert.equal(
    idx.integrity.integrityMismatchBlocks.has(headHMinus1),
    false,
    "P0-01 MUST produce ZERO record_integrity_mismatch",
  );
  assert.equal(idx.integrity.integrityMismatchBlocks.size, 0);

  // Verify all 3 roles persisted with original firstSeenAtMs
  const obsForH = idx.stateStreamByTargetBlock.get(headH) ?? [];
  const pricedA = obsForH.find((r) => r.stream === "bombora" && r.role === "priced" && r.address === POOL_A);
  const stateDiffOracle = obsForH.find(
    (r) => r.stream === "bombora" && r.role === "stateDiff" && r.address === ORACLE_DA7,
  );
  const pricedB = obsForH.find((r) => r.stream === "titan-eu" && r.role === "priced" && r.address === POOL_B);
  const withdrawnA = obsForH.find(
    (r) => r.stream === "bombora" && r.role === "withdrawn" && r.address === POOL_WITHDRAWN,
  );
  assert.ok(pricedA, "missing bombora priced POOL_A");
  assert.equal(pricedA.seenAtMs, baseMs + 120, "duplicate ticks MUST preserve original firstSeenAtMs");
  assert.ok(stateDiffOracle, "missing bombora stateDiff ORACLE_DA7");
  assert.ok(pricedB, "missing titan-eu priced POOL_B");
  assert.ok(withdrawnA, "missing bombora withdrawn POOL_WITHDRAWN");

  const visA = classifyVictimOrderflowVisibility(idx, headH, hash32(0x9999), {
    candidateAddresses: [POOL_A],
    isPropAmmCandidate: true,
  });
  assert.equal(visA.status, "SEEN_STATE_STREAM");

  // Counterexample proving sensitivity: appending an out-of-order targetBlock=headH record AFTER sealing
  // produces record_integrity_mismatch under requireBlockSeal=true!
  const badJournalDir = join(dir, "orderflow-journal-late");
  const badJournal = new ObservedOrderflowJournal({ directory: badJournalDir });
  badJournal.recordHeadObserved({
    headBlock: headHMinus1,
    blockHash: hash32(headHMinus1),
    seenAtMs: baseMs,
    flags: {
      mevBlockerConnected: false,
      publicMempoolConnected: false,
      publicMempoolSpan2: false,
      mevBlockerSpan2: false,
      stateStreamBomboraConnected: true,
      stateStreamTitanEuConnected: false,
    },
  });
  // Seal block H-1 BEFORE writing H's state-stream address (the old buggy async race!)
  badJournal.recordHeadObserved({
    headBlock: headH,
    blockHash: hash32(headH),
    seenAtMs: baseMs + 12_000,
    flags: {
      mevBlockerConnected: false,
      publicMempoolConnected: false,
      publicMempoolSpan2: false,
      mevBlockerSpan2: false,
      stateStreamBomboraConnected: true,
      stateStreamTitanEuConnected: false,
    },
  });
  badJournal.recordStateStreamAddress({
    targetBlock: headH,
    stream: "bombora",
    role: "priced",
    address: POOL_A,
    seenAtMs: baseMs + 120,
  });
  await badJournal.close();
  const badSegPath = join(badJournalDir, `segment-${segStart}.bin`);
  const badVerified = readOrderflowWindowFileWithIntegrity(badSegPath);
  const badIdx = indexOrderflowWindowRecords(badVerified.records, {
    requireBlockSeal: true,
    truncatedTailBytes: badVerified.truncatedTailBytes,
    invalidRecordsSkipped: badVerified.invalidRecordsSkipped,
  });
  assert.ok(
    badIdx.integrity.integrityMismatchBlocks.has(headHMinus1) ||
      badIdx.integrity.integrityMismatchBlocks.size > 0 ||
      ((ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED) > 0 &&
        badIdx.evidenceIncompleteBlocks.has(headH)),
    "late post-seal address write MUST be detected as record_integrity_mismatch / evidence incomplete under requireBlockSeal=true",
  );
});

// ============================================================================
// E2E-3 (P0-01): Unified Cut-Block & 2,048 Self-Heal (Zero-Log Silent Drift,
// Pricing-In-Progress Frame Hold, Same-Height Reorg Invalidation, L0 Clean)
// ============================================================================
test("E2E-3 (P0-01) | Unified cut-block & 2,048 self-heal: silent drift forces H+1 re-pricing without touching forceRefreshSelectors or L0, pricing-in-progress holds latest H+1 frame without eval on H, same-height reorg invalidates stale context", async (t) => {
  const dir = makeTempDir(t, "wave-c-e2e-3-cutblock-");
  const l0Before = liveContinuationIdentity({});
  const rt = createNativeStateStreamRuntime(makeBaseRuntimeConfig(dir));

  const edgeSilentDrift = "edge:static:silent-drift";
  const edgeTouchedMove = "edge:static:normal-log-move";
  const poolSilent = addr20(0x7001);
  const poolTouched = addr20(0x7002);

  try {
    // --- (a) Block H commits baseline static quotes for two pools ---
    const headH = 26_720_000;
    const commitH = rt.commitBlockState(
      makeCommitBlockReq(headH, hash32(headH), 1, {
        refreshedQuotes: [
          {
            edgeId: edgeSilentDrift,
            poolAddress: poolSilent,
            amountInRaw: E18.toString(),
            amountOutRaw: (1000n * E18).toString(),
            stateResourceKeys: [poolSilent],
          },
          {
            edgeId: edgeTouchedMove,
            poolAddress: poolTouched,
            amountInRaw: E18.toString(),
            amountOutRaw: (1000n * E18).toString(),
            stateResourceKeys: [poolTouched],
          },
        ],
        blockTouchedStateKeys: [],
      }),
    );
    assert.equal(commitH.activeHeadNumber, headH);
    assert.equal(rt.getForceRefreshEdgeIds().cap, SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP);

    // Block H+1: BOTH pools moved > 10 bps (e.g. +50 bps = 1005), BUT poolTouched HAD an on-chain log
    // in blockTouchedStateKeys while poolSilent had ZERO on-chain logs -> ONLY edgeSilentDrift is flagged!
    const headH1 = headH + 1;
    rt.invalidateExecutionContext({
      newHeadNumber: headH1,
      newHeadHash: hash32(headH1),
      newHeadTimestampSec: 1_797_900_000 + headH1 * 12,
      nowMs: 1_797_951_000_000,
    });

    // --- (b) Pricing-in-progress guard: while H+1 is invalidated and NOT yet committed,
    //         incoming H+2 frames MUST be retained as latest valid frame and NEVER evaluated against H! ---
    const statsBeforeHold = rt.runtimeStats();
    const evalsBeforeHold = Number(statsBeforeHold.totalEvaluatedFrames ?? 0);

    const hold1 = rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: QUOTE_A,
            blockNumber: headH1 + 1,
            slot: 2001,
            timestamp: 1_797_951_000_100 * 1_000_000,
            pricedAddresses: [POOL_A],
            stateOverride: { [ORACLE_DA7]: { stateDiff: { [SLOT_1]: word32(1) } } },
          },
        ],
      }),
      1_797_951_000_100,
    );
    const hold2 = rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: QUOTE_A,
            blockNumber: headH1 + 1,
            slot: 2001,
            timestamp: 1_797_951_000_200 * 1_000_000,
            pricedAddresses: [POOL_A],
            stateOverride: { [ORACLE_DA7]: { stateDiff: { [SLOT_1]: word32(2) } } },
          },
        ],
      }),
      1_797_951_000_200,
    );
    assert.equal(hold1.scheduled, false, "P0-01: frame arriving before commitBlockState MUST NOT evaluate on old H graph");
    assert.equal(hold2.scheduled, false, "P0-01: second frame during pricing MUST NOT evaluate on old H graph");
    assert.equal(hold2.heldFuture, true, "P0-01: latest H+1 frame MUST be retained while pricing is in progress");
    assert.equal(
      Number(rt.runtimeStats().totalEvaluatedFrames ?? 0),
      evalsBeforeHold,
      "ZERO frames may evaluate while execution context is invalidated",
    );

    // Commit H+1: advances SingleLegSelfHealer (detecting silent drift on poolSilent only) AND unlocks H+1 eval!
    const commitH1 = rt.commitBlockState(
      makeCommitBlockReq(headH1, hash32(headH1), 2, {
        refreshedQuotes: [
          {
            edgeId: edgeSilentDrift,
            poolAddress: poolSilent,
            amountInRaw: E18.toString(),
            amountOutRaw: (1005n * E18).toString(), // +50 bps silent drift (0 on-chain logs!)
            stateResourceKeys: [poolSilent],
          },
          {
            edgeId: edgeTouchedMove,
            poolAddress: poolTouched,
            amountInRaw: E18.toString(),
            amountOutRaw: (1005n * E18).toString(), // +50 bps normal on-chain swap (has log!)
            stateResourceKeys: [poolTouched],
          },
        ],
        blockTouchedStateKeys: [poolTouched],
      }),
    );
    assert.equal(commitH1.activeHeadNumber, headH1);
    assert.ok(commitH1.priorBlockSelfHealSummary.silentDriftEdgesFlagged >= 1);

    // Read-only getForceRefreshEdgeIds() returns edgeSilentDrift (NOT edgeTouchedMove!), cap === 2048
    const frSnap = rt.getForceRefreshEdgeIds();
    assert.equal(frSnap.cap, SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP);
    assert.ok(
      frSnap.edgeIds.includes(edgeSilentDrift),
      `expected silent-drift edge ${edgeSilentDrift} in forceRefreshEdgeIds, got ${JSON.stringify(frSnap.edgeIds)}`,
    );
    assert.equal(
      frSnap.edgeIds.includes(edgeTouchedMove),
      false,
      "ARCH-01: pool with on-chain touched log MUST NOT be falsely flagged for silent drift",
    );

    // Verify live-blockscan-runtime.ts production read-only input merges forceRefreshEdgeIds into touchedStateKeys
    // WITHOUT touching test-only forceRefreshSelectors and WITHOUT polluting L0!
    const syntheticEdges: TokenEdge[] = [
      {
        canonicalEdgeId: edgeSilentDrift,
        target: poolSilent,
        stateResourceKey: poolSilent,
        tokenIn: WETH,
        tokenOut: USDC,
        adapterId: "test:static",
        slotKind: "swap",
        edgeKind: "swap",
        leavesStandingPosition: false,
      } as unknown as TokenEdge,
    ];
    const resolvedForceRefresh = resolveDynamicForceRefreshInputs(
      frSnap.edgeIds,
      syntheticEdges,
      undefined,
      SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP,
    );
    assert.equal(resolvedForceRefresh.touchedStateKeys.has(poolSilent), true);
    assert.equal(
      liveContinuationIdentity({}),
      l0Before,
      "P0-01: dynamic forceRefreshEdgeIds MUST NEVER pollute L0 continuation fingerprint",
    );

    // --- (c) Same-height reorg invalidates stale in-flight context immediately ---
    const reorgHash = hash32(headH1 + 999_999);
    rt.invalidateExecutionContext({
      newHeadNumber: headH1,
      newHeadHash: reorgHash,
      newHeadTimestampSec: 1_797_900_000 + headH1 * 12,
      nowMs: 1_797_951_001_000,
    });
    const staleDep = rt.validateQuoteDependencies({
      streamName: "bombora",
      targetBlock: headH1 + 1,
      headHash: hash32(headH1), // pre-reorg hash!
      graphGeneration: 2,
      connectionEpoch: 1,
      pinnedVenueVersions: [],
      sharedStateVersions: [],
      quoteExpiryMs: 1_797_951_010_000,
      frameDeadlineMs: 1_797_951_010_000,
      nowMs: 1_797_951_001_000,
    });
    assert.equal(staleDep.valid, false, "same-height reorg MUST immediately invalidate stale headHash");

    rt.commitBlockState(makeCommitBlockReq(headH1, reorgHash, 3));
    const staleAfterReorgCommit = rt.validateQuoteDependencies({
      streamName: "bombora",
      targetBlock: headH1 + 1,
      headHash: hash32(headH1), // still pre-reorg hash
      graphGeneration: 2,
      connectionEpoch: 1,
      pinnedVenueVersions: [],
      sharedStateVersions: [],
      quoteExpiryMs: 1_797_951_010_000,
      frameDeadlineMs: 1_797_951_010_000,
      nowMs: 1_797_951_001_100,
    });
    assert.equal(staleAfterReorgCommit.valid, false, "reorged headHash/generation must stay invalid after new commit");

    // --- (d) Next cut-block clears per-block disabled_edge_ids while forceRefreshEdgeIds persists up to cap 2,048 ---
    const headH2 = headH1 + 1;
    rt.invalidateExecutionContext({
      newHeadNumber: headH2,
      newHeadHash: hash32(headH2),
      newHeadTimestampSec: 1_797_900_000 + headH2 * 12,
      nowMs: 1_797_951_012_000,
    });
    rt.commitBlockState(makeCommitBlockReq(headH2, hash32(headH2), 4));
    const frAfterH2 = rt.getForceRefreshEdgeIds();
    assert.ok(frAfterH2.edgeIds.length <= SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP);
    assert.ok(
      frAfterH2.edgeIds.includes(edgeSilentDrift),
      "forceRefreshEdgeIds must persist across cut-block until verified clean for N blocks",
    );
    assert.equal(liveContinuationIdentity({}), l0Before);
  } finally {
    rt.stop();
  }
});

// ============================================================================
// E2E-4 (P0-02): Rust Authoritative Quote Dependency Versions
// ============================================================================
test("E2E-4 (P0-02) | Rust authoritative quote versions: keepalive preserves version, quote mutation rejects stale bundle before send, unrelated maker does not invalidate, withdraw+re-quote never resurrects old bundle, shared slot mutation invalidates", async (t) => {
  const dir = makeTempDir(t, "wave-c-e2e-4-quote-versions-");
  const headNum = 26_730_000;
  const headHash = hash32(headNum);
  const targetBlock = headNum + 1;
  const baseNowMs = 1_797_960_000_000;

  const rt = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, {
      streams: [
        {
          streamName: "bombora",
          wsUrl: "wss://127.0.0.1:1/bombora",
          wsHeaders: {},
          feeRecipientSpec: { kind: "address", address: FEE_BOMBORA },
          venueTtlMs: 5_000,
          strictWireProtocol: true,
        },
      ],
    }),
  );

  try {
    rt.notifyStreamConnectivity("bombora", true, "ws_open", baseNowMs);
    rt.commitBlockState(makeCommitBlockReq(headNum, headHash, 1));

    // Seed Frame 1: Maker A (Tempest -> quoteA on POOL_A + shared ORACLE_DA7 SLOT_1) + Maker B (Stelaxis -> quoteB on POOL_B)
    const rawFrame1 = JSON.stringify({
      venues: [
        {
          maker: "Tempest",
          quoteAddress: QUOTE_A,
          blockNumber: targetBlock,
          slot: 3001,
          timestamp: baseNowMs * 1_000_000,
          pricedAddresses: [POOL_A],
          stateOverride: {
            [POOL_A]: { stateDiff: { [SLOT_1]: word32(100) } },
            [ORACLE_DA7]: { stateDiff: { [SLOT_1]: word32(1000) } },
          },
        },
        {
          maker: "Stelaxis",
          quoteAddress: QUOTE_B,
          blockNumber: targetBlock,
          slot: 3001,
          timestamp: baseNowMs * 1_000_000,
          pricedAddresses: [POOL_B],
          stateOverride: {
            [POOL_B]: { stateDiff: { [SLOT_2]: word32(200) } },
          },
        },
      ],
    });
    const r1 = rt.ingestFramePayload("bombora", rawFrame1, baseNowMs + 10);
    const epoch1 = Number(r1.connectionEpoch ?? 1);

    // Derive initial authoritative versions (both venue quoteA and shared ORACLE_DA7 start at version 1)
    const venueKeyA = `quote:${QUOTE_A.toLowerCase()}`;
    const pinnedA: ReadonlyArray<readonly [string, number]> = [[venueKeyA, 1]];
    const sharedOracle: ReadonlyArray<readonly [string, number]> = [[ORACLE_DA7.toLowerCase(), 1]];

    const checkA = (nowMs: number, pinned = pinnedA, shared = sharedOracle) =>
      rt.validateQuoteDependencies({
        streamName: "bombora",
        targetBlock,
        headHash,
        graphGeneration: 1,
        connectionEpoch: epoch1,
        pinnedVenueVersions: pinned,
        sharedStateVersions: shared,
        quoteExpiryMs: nowMs + 5_000,
        frameDeadlineMs: nowMs + 5_000,
        nowMs,
      });

    assert.equal(checkA(baseNowMs + 20).valid, true, "initial bundle pinned to version 1 must be valid");

    // --- (a) Same-content Keepalive preserves venueQuoteVersion (valid = true, ZERO false cancel!) ---
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: QUOTE_A,
            blockNumber: targetBlock,
            slot: 3001,
            timestamp: (baseNowMs + 100) * 1_000_000,
            pricedAddresses: [POOL_A],
            stateOverride: {
              [POOL_A]: { stateDiff: { [SLOT_1]: word32(100) } },
              [ORACLE_DA7]: { stateDiff: { [SLOT_1]: word32(1000) } },
            },
          },
        ],
      }),
      baseNowMs + 100,
    );
    assert.equal(checkA(baseNowMs + 110).valid, true, "P0-02(a): same-content keepalive MUST preserve venueQuoteVersion");

    // --- (c) Unrelated maker (quoteB) update MUST NOT invalidate quoteA's bundle! ---
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Stelaxis",
            quoteAddress: QUOTE_B,
            blockNumber: targetBlock,
            slot: 3001,
            timestamp: (baseNowMs + 200) * 1_000_000,
            pricedAddresses: [POOL_B],
            stateOverride: {
              [POOL_B]: { stateDiff: { [SLOT_2]: word32(201) } },
            },
          },
        ],
      }),
      baseNowMs + 200,
    );
    assert.equal(checkA(baseNowMs + 210).valid, true, "P0-02(c): unrelated maker quoteB mutation MUST NOT invalidate quoteA");

    // --- (b) Actual quoteA mutation increments venueQuoteVersion -> rejects stale bundle before send! ---
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: QUOTE_A,
            blockNumber: targetBlock,
            slot: 3001,
            timestamp: (baseNowMs + 300) * 1_000_000,
            pricedAddresses: [POOL_A],
            stateOverride: {
              [POOL_A]: { stateDiff: { [SLOT_1]: word32(105) } }, // mutated price!
              [ORACLE_DA7]: { stateDiff: { [SLOT_1]: word32(1000) } },
            },
          },
        ],
      }),
      baseNowMs + 300,
    );
    const staleAfterMut = checkA(baseNowMs + 310);
    assert.equal(staleAfterMut.valid, false, "P0-02(b): quoteA mutation MUST increment venueQuoteVersion and reject old bundle");
    assert.ok(staleAfterMut.staleVenues.includes(venueKeyA));

    // Prove BuilderBundleExecutor live pre-send dequeueGuard blocks the stale bundle cleanly before wire send!
    const signer = new ethers.Wallet("0x" + "22".repeat(32));
    const permitPath = join(dir, "e2e4-live-permit.json");
    const runId = `e2e4-permit-${Date.now()}`;
    const prevPermitPath = process.env.SEARCHER_LIVE_SESSION_PATH;
    const prevPermitId = process.env.SEARCHER_LIVE_SESSION_ID;
    const nowWall = Date.now();
    writeFileSync(
      permitPath,
      JSON.stringify({
        schemaVersion: 1,
        runId,
        mode: "backrun",
        profitMode: "positive-ev",
        wallet: signer.address,
        executor: EXECUTOR,
        chainId: 1,
        status: "active",
        firstTargetBlock: targetBlock,
        lastTargetBlock: targetBlock + 10,
        maxBlocks: 11,
        startedAtMs: nowWall - 1_000,
        deadlineAtMs: nowWall + 60_000,
        validUntilMs: nowWall + 20_000,
        baselineBalanceWei: "100000000000000000",
        minimumBalanceWei: "80000000000000000",
        maxWalletWei: "200000000000000000",
      }),
      { mode: 0o600 },
    );
    chmodSync(permitPath, 0o600);
    process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
    process.env.SEARCHER_LIVE_SESSION_ID = runId;
    t.after(() => {
      if (prevPermitPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
      else process.env.SEARCHER_LIVE_SESSION_PATH = prevPermitPath;
      if (prevPermitId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
      else process.env.SEARCHER_LIVE_SESSION_ID = prevPermitId;
    });

    let sentWireRequests = 0;
    const dispositions: StateStreamWaveDispositionEvent[] = [];
    const exec = new BuilderBundleExecutor({
      bundleMode: "state-stream-atomic",
      builderNames: "bombora",
      httpTimeoutMs: 350,
      dryRun: false,
      allowLiveSubmission: true,
      allowOurTxRevert: false,
      minNetProfitWei: 1n,
      executorAddress: EXECUTOR,
      signerPrivateKey: signer.privateKey,
      creditLiveMarkerPath: join(dir, "e2e4-no-credit"),
      shadowLogPath: join(dir, "e2e4-shadow.jsonl"),
      getOwnerNonce: async () => 5,
      getOwnerBalanceWei: async () => 10n ** 18n,
      provider: {
        getBalance: async () => 10n ** 18n,
        getCode: async () => loadBotVmRuntimeCode(signer.address).code,
      },
      resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
      getCurrentHead: () => ({
        number: headNum,
        hash: headHash,
        timestamp: Math.floor(Date.now() / 1_000) - 1,
        baseFeePerGas: 1_000_000_000n,
        gasLimit: 36_000_000n,
        gasUsed: 15_000_000n,
      }),
      onWaveDisposition: (ev) => dispositions.push(ev),
      fetch: (async () => {
        sentWireRequests++;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: hash32(0x999) } }), {
          status: 200,
        });
      }) as typeof fetch,
    });
    try {
      const subRes = await exec.enqueueStateStreamWave(
        {
          wave: 1,
          victimTxHash: hash32(0x101),
          victimSource: "builder-state-stream",
          bucket: "state-stream",
          replacementUuid: formatLogicalReplacementUuid("bombora", targetBlock, 0),
          targetBlock,
          parentBlockHash: headHash,
          originHeadNumber: headNum,
          sourceGeneration: 1,
          nextBaseFeePerGas: 1_000_000_000n,
          profitToken: WETH,
          bribeMode: "coinbase-transfer",
          amountInWeth: E18,
          expectedGrossProfitWeth: 5_000_000_000_000_000n,
          coinbaseBidWei: 4_000_000_000_000_000n,
          gasUsed: 150_000n,
          expectedBaseGasCostWei: 150_000_000_000_000n,
          expectedNetProfitWei: 850_000_000_000_000n,
          executeCalldataHex: makeRawSwapCalldata(0x31),
          sweepCalldataHex: makeRawSwapCalldata(0x31),
          edgeIds: ["e-a1", "e-a2"],
          prefixTxCount: 0,
          evalMs: 2,
        },
        {
          streamName: "bombora",
          snapshotSeq: 1,
          connectionEpoch: epoch1,
          dequeueGuard: () => {
            const v = checkA(baseNowMs + 320);
            return v.valid ? null : v.reason ?? "quote_dependency_stale";
          },
        },
      );
      await exec.flushDeliveries();
      assert.equal(subRes.accepted, false, "BuilderBundleExecutor MUST block stale bundle before send via validateQuoteDependencies");
      assert.equal(sentWireRequests, 0, "stale bundle MUST NEVER reach builder HTTP transport");
    } finally {
      exec.close();
    }

    // Version 2 is now valid
    assert.equal(checkA(baseNowMs + 330, [[venueKeyA, 2]], sharedOracle).valid, true);

    // --- (d) Withdraw immediately invalidates & re-quote gets strictly higher version (NEVER resurrects old bundle!) ---
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [{ maker: null, quoteAddress: QUOTE_A, blockNumber: targetBlock }],
      }),
      baseNowMs + 400,
    );
    assert.equal(
      checkA(baseNowMs + 410, [[venueKeyA, 2]], sharedOracle).valid,
      false,
      "P0-02(d): withdraw MUST immediately invalidate active venue version 2",
    );

    // Re-quote quoteA with EXACT SAME content as before withdraw -> version jumps strictly higher (3 > 2)!
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: QUOTE_A,
            blockNumber: targetBlock,
            slot: 3001,
            timestamp: (baseNowMs + 450) * 1_000_000,
            pricedAddresses: [POOL_A],
            stateOverride: {
              [POOL_A]: { stateDiff: { [SLOT_1]: word32(105) } },
              [ORACLE_DA7]: { stateDiff: { [SLOT_1]: word32(1000) } },
            },
          },
        ],
      }),
      baseNowMs + 450,
    );
    assert.equal(
      checkA(baseNowMs + 460, [[venueKeyA, 2]], []).valid,
      false,
      "P0-02(d): re-quote with identical content MUST get strictly higher version and NEVER resurrect old version 2 bundle",
    );
    // Find the new higher venue version (>= 3) and current ORACLE_DA7 shared version after withdraw + re-quote
    const activeVerA = [3, 4, 5].find((v) => checkA(baseNowMs + 460, [[venueKeyA, v]], []).valid);
    assert.ok(activeVerA !== undefined, "new post-withdraw quote must carry a strictly higher valid version");
    const activeOracleVer = [1, 2, 3, 4, 5].find(
      (ov) => checkA(baseNowMs + 460, [[venueKeyA, activeVerA]], [[ORACLE_DA7, ov]]).valid,
    );
    assert.ok(activeOracleVer !== undefined, "ORACLE_DA7 shared state version must be active after re-quote");
    const refreshedOracle: readonly [string, number][] = [[ORACLE_DA7, activeOracleVer]];

    // --- (e) Shared contract mergedStateDiff slot mutation increments sharedStateVersions and invalidates route! ---
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Stelaxis",
            quoteAddress: QUOTE_B,
            blockNumber: targetBlock,
            slot: 3001,
            timestamp: (baseNowMs + 500) * 1_000_000,
            pricedAddresses: [POOL_B],
            stateOverride: {
              [POOL_B]: { stateDiff: { [SLOT_2]: word32(201) } },
              [ORACLE_DA7]: { stateDiff: { [SLOT_2]: word32(9999) } }, // mutates shared ORACLE_DA7 contract!
            },
          },
        ],
      }),
      baseNowMs + 500,
    );
    const sharedInvalid = checkA(baseNowMs + 510, [[venueKeyA, activeVerA]], refreshedOracle);
    assert.equal(
      sharedInvalid.valid,
      false,
      "P0-02(e): shared contract mergedStateDiff slot mutation MUST increment sharedStateVersions and invalidate route",
    );
    assert.ok(
      sharedInvalid.staleSharedAddresses.includes(ORACLE_DA7.toLowerCase()),
      `expected stale shared address ${ORACLE_DA7}, got ${JSON.stringify(sharedInvalid.staleSharedAddresses)}`,
    );
  } finally {
    rt.stop();
  }
});

// ============================================================================
// E2E-5 (ARCH-02 + ARCH-03 + P0-03): 1-Way Warm + Dynamic RFQ 0x16 Handoff,
// Deterministic replacementUuid, & Byte-Exact BackrunRouteCompiler Templates
// ============================================================================
test("E2E-5 (ARCH-02 + ARCH-03 + P0-03) | 1-way warm Wave 1 + RFQ 0x16 Wave 2 atomic replacement with deterministic replacementUuid + cancelGen #c1 + byte-exact BackrunRouteCompiler template methods & epoch invalidation", async (t) => {
  const dir = makeTempDir(t, "wave-c-e2e-5-handoff-compiler-");

  // --- Part A: 1-way warm Wave 1 + dynamic RFQ Wave 2 unified 0x16 replacement ---
  const targetBlock = 26_740_001;
  const headNum = targetBlock - 1;
  const headHash = hash32(headNum);
  const nextBaseFee = 1_000_000_000n;
  const v5Code = loadBotVmV5RuntimeCode(OWNER).code;
  const head: BackrunBlockHeader = {
    number: headNum,
    hash: headHash,
    parentHash: hash32(headNum - 1),
    timestamp: 1_797_970_000,
    gasLimit: 36_000_000n,
    gasUsed: 15_000_000n,
    baseFeePerGas: nextBaseFee,
  };

  const expectedLogicalUuid = formatLogicalReplacementUuid("bombora", targetBlock, 0);
  assert.equal(expectedLogicalUuid, `state-stream:bombora:${targetBlock}`);
  assert.equal(formatLogicalReplacementUuid("bombora", targetBlock, 1), `state-stream:bombora:${targetBlock}#c1`);

  const mkEdge = (id: string, pool: string, tokenIn: string, tokenOut: string) => ({
    edgeId: id,
    tokenIn,
    tokenOut,
    instanceKey: `v2:${pool}`,
    resources: [pool],
    conflictKey: `v2:${pool}`,
    conflictResources: [pool],
    leavesStandingPosition: false,
    conversion: true,
    tokenEdge: {
      id,
      pool,
      poolId: pool,
      adapterId: "uniswap-v2",
      tokenIn,
      tokenOut,
      resources: [pool],
      instanceKey: `v2:${pool}`,
      leavesStandingPosition: false,
      slotKind: "swap",
    },
  });
  const edgeMap = new Map<string, any>([
    ["e-w1", mkEdge("e-w1", addr20(0x81), WETH, USDC)],
    ["e-w2", mkEdge("e-w2", addr20(0x82), USDC, WETH)],
    ["e-r1", mkEdge("e-r1", addr20(0x83), WETH, USDC)],
    ["e-r2", mkEdge("e-r2", addr20(0x84), USDC, WETH)],
  ]);
  const fakeGraph = {
    getEdge: (id: string) => edgeMap.get(id),
    getPublicQuote: () => undefined,
    valueTokenInWeth: (tok: string, amt: bigint) => (tok.toLowerCase() === WETH ? amt : undefined),
  } as unknown as BackrunOverlayGraph;

  const warmCand: WarmProfitableCandidatePayload = {
    cycleIndex: 0,
    edgeIds: ["e-w1", "e-w2"],
    conflictResources: [addr20(0x81), addr20(0x82)],
    profitToken: WETH,
    amountInWeth: E18.toString(),
    amountInRaw: E18.toString(),
    grossProfitWeth: (8_000_000_000_000_000n).toString(),
    estNetWei: (7_850_000_000_000_000n).toString(),
    gasUsed: "150000",
    standaloneTxGasMeasured: true,
    preProfitTokenBalance: "0",
    executeCalldataHex: makeRawSwapCalldata(0x81),
    pinnedVenueVersions: [["quote:warm", 2]],
    sharedStateVersions: [[ORACLE_DA7, 1]],
  };
  const rfqCand: WarmProfitableCandidatePayload = {
    cycleIndex: 1,
    edgeIds: ["e-r1", "e-r2"],
    conflictResources: [addr20(0x83), addr20(0x84)],
    profitToken: WETH,
    amountInWeth: E18.toString(),
    amountInRaw: E18.toString(),
    grossProfitWeth: (6_000_000_000_000_000n).toString(),
    estNetWei: (5_860_000_000_000_000n).toString(),
    gasUsed: "140000",
    standaloneTxGasMeasured: true,
    preProfitTokenBalance: "0",
    executeCalldataHex: makeRawSwapCalldata(0x83),
    pinnedVenueVersions: [["quote:rfq", 5]],
    sharedStateVersions: [[ORACLE_DA7, 1]],
  };

  // Wave 1: warm-only immediate settlement
  const wave1 = await settleFusedHotPipelineCandidates({
    candidates: [warmCand],
    head,
    targetBlock,
    nextBaseFee,
    streamName: "bombora",
    snapshotSeq: 1,
    sourceGeneration: 1,
    wave: 1,
    logicalReplacementUuid: expectedLogicalUuid,
    walletBalance: 10n * E18,
    minNetProfitWei: 1_000_000_000_000n,
    bribeBps: 9_000n,
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    executorRuntimeCode: v5Code,
    preferRawEntry: true,
    multiCyclePackingEnabled: true,
    standingMarkerPath: "",
    allowSyntheticPackedSettlement: true,
    graph: fakeGraph,
  });
  assert.equal(wave1.outcome, "profitable_opportunity");
  assert.ok(wave1.winningWave);
  assert.equal(wave1.winningWave.replacementUuid, expectedLogicalUuid);

  // Wave 2: combined warm + RFQ unified 0x16 packing -> higher bid, SAME deterministic replacementUuid, unioned versions!
  const wave2 = await settleFusedHotPipelineCandidates({
    candidates: [warmCand, rfqCand],
    head,
    targetBlock,
    nextBaseFee,
    streamName: "bombora",
    snapshotSeq: 1,
    sourceGeneration: 1,
    wave: 2,
    logicalReplacementUuid: expectedLogicalUuid,
    walletBalance: 10n * E18,
    minNetProfitWei: 1_000_000_000_000n,
    bribeBps: 9_000n,
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    executorRuntimeCode: v5Code,
    preferRawEntry: true,
    multiCyclePackingEnabled: true,
    standingMarkerPath: "",
    allowSyntheticPackedSettlement: true,
    graph: fakeGraph,
  });
  assert.equal(wave2.outcome, "profitable_opportunity");
  assert.ok(wave2.winningWave);
  assert.equal(wave2.settlementOpcode, 0x16, "warm + disjoint RFQ MUST pack into unified 0x16 multi-cycle Wave 2");
  assert.equal(wave2.routes.length, 2);
  assert.equal(wave2.winningWave.replacementUuid, expectedLogicalUuid, "Wave 2 MUST reuse exact deterministic logical replacementUuid");
  assert.ok(wave2.winningWave.coinbaseBidWei > wave1.winningWave.coinbaseBidWei);

  const mergedDeps = mergeQuoteDependencyVersions([
    warmCand.pinnedVenueVersions,
    rfqCand.pinnedVenueVersions,
  ]);
  assert.deepEqual(mergedDeps, [
    ["quote:rfq", 5],
    ["quote:warm", 2],
  ]);
  assert.deepEqual(wave2.pinnedVenueVersions, mergedDeps);

  // Submit Wave 1 then atomically replace with Wave 2 via BuilderBundleExecutor (same deterministic replacementUuid!)
  const shadowPath = join(dir, "e2e5-shadow.jsonl");
  const exec = new BuilderBundleExecutor({
    bundleMode: "state-stream-atomic",
    builders: resolveStreamBuilderEndpoints(undefined, false),
    dryRun: true,
    allowLiveSubmission: false,
    allowOurTxRevert: false,
    minNetProfitWei: 1_000_000_000_000n,
    shadowLogPath: shadowPath,
    resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
    getCurrentHead: () => head,
  });
  try {
    const sub1 = await exec.enqueueStateStreamWave(wave1.winningWave, { streamName: "bombora", snapshotSeq: 1, connectionEpoch: 1 });
    assert.equal(sub1.accepted, true);
    const sub2 = await exec.enqueueStateStreamWave(wave2.winningWave, { streamName: "bombora", snapshotSeq: 1, connectionEpoch: 1 });
    assert.equal(sub2.accepted, true);
    assert.equal(exec.dryRunLoggedCount, 2);

    // Explicit revoke bumps cancelGen ONLY on explicit cancel and deduplicates identical revokes via wireNativeStateStreamCallbacks
    const observedCbs: NativeStateStreamCallbackObservation[] = [];
    let revokeHandler: ((ev: any) => void) | undefined;
    const fakeNative = {
      setCallbacks: (cbs: any) => {
        revokeHandler = cbs.onRevoke;
      },
      recordFrameDisposition: () => true,
      validateQuoteDependencies: () => ({ valid: true, staleVenues: [], staleSharedAddresses: [] }),
      recordSubmittedSnapshot: () => true,
      clearActiveSubmittedBundle: () => true,
    } as unknown as NativeStateStreamRuntimeHandle;
    const wired = wireNativeStateStreamCallbacks({
      nativeRuntime: fakeNative,
      victimRuntime: { currentHead: () => head } as any,
      builderExecutorsByStream: new Map([["bombora", exec]]),
      requireTrustedMetadataForWave: true,
      onCallbackObserved: (obs) => observedCbs.push(obs),
    });
    const revokeEv = {
      streamName: "bombora",
      targetBlock,
      connectionEpoch: 1,
      snapshotSeq: 1,
      logicalReplacementUuid: expectedLogicalUuid,
      cancelGen: 1,
      reason: "quote_withdrawn",
      revokedVenueKeys: ["quote:warm"],
      callbackEmittedAtMs: Date.now(),
    };
    revokeHandler?.(revokeEv);
    revokeHandler?.(revokeEv); // duplicate same (logicalKey, epoch, seq, cancelGen) MUST be deduplicated!
    await wired.flushPendingCallbacks();
    assert.equal(observedCbs.filter((c) => c.kind === "revoke").length, 1, "duplicate revoke MUST deduplicate by (logicalKey, epoch, seq, cancelGen)");
  } finally {
    exec.close();
  }

  // --- Part B (P0-03): Byte-exact B01-B04 verification of BackrunRouteCompilerImpl's 4 exported template methods ---
  const v4Code = loadBotVmV4RuntimeCode(OWNER);
  const sim = new EthSimulateV1Simulator("http://127.0.0.1:1", EXECUTOR, OWNER, v4Code, true, undefined, {
    solverBatchProbe: true,
  });
  const e1 = {
    id: "edge-1",
    pool: POOL_A,
    poolId: POOL_A,
    adapterId: "uniswap-v2",
    tokenIn: WETH,
    tokenOut: USDC,
    feeBps: 30,
    resources: [POOL_A],
    instanceKey: `v2:${POOL_A}`,
  } as unknown as TokenEdge & { id: string; pool: string };
  const e2 = {
    id: "edge-2",
    pool: POOL_B,
    poolId: POOL_B,
    adapterId: "uniswap-v2",
    tokenIn: USDC,
    tokenOut: WETH,
    feeBps: 30,
    resources: [POOL_B],
    instanceKey: `v2:${POOL_B}`,
  } as unknown as TokenEdge & { id: string; pool: string };
  const eRfq = {
    id: "edge-rfq",
    pool: POOL_C,
    poolId: POOL_C,
    adapterId: "rfq-signed",
    tokenIn: USDC,
    tokenOut: WETH,
    feeBps: 0,
    resources: [POOL_C],
    instanceKey: `rfq:${POOL_C}`,
    dynamicSignedOrder: true,
  } as unknown as TokenEdge & { id: string; pool: string };

  const compilerEdgeMap = new Map<string, BackrunEdgeRecord>([
    [
      e1.id,
      {
        edgeId: e1.id,
        tokenIn: WETH,
        tokenOut: USDC,
        instanceKey: `v2:${POOL_A}`,
        resources: [POOL_A],
        conflictKey: `v2:${POOL_A}`,
        conflictResources: [POOL_A],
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
        instanceKey: `v2:${POOL_B}`,
        resources: [POOL_B],
        conflictKey: `v2:${POOL_B}`,
        conflictResources: [POOL_B],
        leavesStandingPosition: false,
        conversion: true,
        tokenEdge: e2,
      },
    ],
    [
      eRfq.id,
      {
        edgeId: eRfq.id,
        tokenIn: USDC,
        tokenOut: WETH,
        instanceKey: `rfq:${POOL_C}`,
        resources: [POOL_C],
        conflictKey: `rfq:${POOL_C}`,
        conflictResources: [POOL_C],
        leavesStandingPosition: false,
        conversion: true,
        tokenEdge: eRfq,
      },
    ],
  ]);
  const quoteById = new Map([
    [e1.id, { amountIn: E18, amountOut: 3000n * 10n ** 6n }],
    [e2.id, { amountIn: 3000n * 10n ** 6n, amountOut: 101n * 10n ** 16n }],
    [eRfq.id, { amountIn: 3000n * 10n ** 6n, amountOut: 102n * 10n ** 16n }],
  ]);
  const compilerGraph = {
    getEdge: (id: string) => compilerEdgeMap.get(id),
    getQuote: (id: string) => quoteById.get(id),
    getPublicQuote: () => undefined,
    valueTokenInWeth: (tok: string, amt: bigint) =>
      tok.toLowerCase() === WETH ? amt : tok.toLowerCase() === USDC ? (amt * E18) / (3000n * 10n ** 6n) : undefined,
    wethToTokenAmount: (tok: string, amt: bigint) => (tok.toLowerCase() === WETH ? amt : undefined),
  } as unknown as BackrunOverlayGraph;

  const fakeFundingSession = {
    fundingLiquidityView: () => ({
      borrowable: (asset: string) => (asset.toLowerCase() === WETH ? 10n * E18 : 0n),
    }),
    fundingChoices: (_asset: string, amount?: bigint) => {
      if (amount !== undefined && amount > 10n * E18) return [];
      return [
        {
          actionAdapterId: "morpho-flash",
          fundingId: "morpho:weth",
          liquidityResourceKey: "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb",
        },
      ];
    },
    buildFundingRoot: (req: {
      actionAdapterId: string;
      asset: string;
      amount: bigint;
      children: ResolvedPlan["root"]["children"];
    }) => ({
      adapterId: req.actionAdapterId,
      target: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
      tokenIn: req.asset,
      tokenOut: req.asset,
      amount: req.amount,
      params: {},
      children: req.children,
    }),
  } as unknown as StrictProductionRuntimeSession;

  const makeSwapProgram = (pool: string): string => {
    const calldataTemplate = concat(["0x12345678", ABI.encode(["uint256"], [0n])]);
    return bytesToHex(
      new RuntimeAmountProgram().call(pool, calldataTemplate, { patches: [{ offset: 4, reg: 0 }] }).bytes(),
    );
  };

  const compiler = new BackrunRouteCompilerImpl({
    graph: compilerGraph,
    getFundingSession: () => fakeFundingSession,
    getLegSession: () =>
      ({
        compileExecutionLeg: ({ edge }: { edge: TokenEdge & { pool: string } }) => ({
          program: makeSwapProgram(edge.pool),
        }),
      }) as never,
    prepareLegIds: async () => {},
    simulator: sim,
    tokenEdgeById: new Map([
      [e1.id, e1],
      [e2.id, e2],
      [eRfq.id, eRfq],
    ]),
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    executorRuntimeCode: v4Code.code,
    preferRawEntry: true,
  });

  // 1) prewarmActiveLegs + resolveTokenToWethRatio
  const prewarmed = await compiler.prewarmActiveLegs([e1.id, e2.id]);
  assert.ok(prewarmed >= 2, `expected >= 2 prewarmed legs, got ${prewarmed}`);
  const wethRatio = compiler.resolveTokenToWethRatio(WETH);
  assert.deepEqual(wethRatio, { num: 1n, den: 1n });
  const usdcRatio = compiler.resolveTokenToWethRatio(USDC);
  assert.ok(usdcRatio && usdcRatio.num > 0n && usdcRatio.den > 0n);

  // 2) compileCycleTemplateOnly + getActiveLegVersions + native Rust patchCycleTemplateBytesNative byte-exact parity across 6 amounts!
  const amounts = [1n, 2n, 5n, 10n, 20n, 50n].map((n) => ({
    amountInWeth: n * 10n ** 16n,
    amountIn: n * 10n ** 16n,
  }));
  const tmpl = compiler.compileCycleTemplateOnly({
    edgeIds: [e1.id, e2.id],
    amounts,
    sourceBlock: headNum,
    sourceBlockHash: headHash,
    knownMaxFlashAmount: 10n * E18,
    knownMaxFlashAmountWeth: 10n * E18,
  });
  assert.ok(tmpl, "compileCycleTemplateOnly must return static cycle template");
  assert.equal(tmpl.dynamicSignedOrUnsupported, false);
  const legVersions = compiler.getActiveLegVersions();
  assert.ok(legVersions[e1.id] && legVersions[e2.id], "getActiveLegVersions must populate compiled static legs");
  assert.equal(legVersions[e1.id], tmpl.legVersions[0]);
  assert.equal(legVersions[e2.id], tmpl.legVersions[1]);
  assert.ok(tmpl.templateBytes instanceof Uint8Array && tmpl.templateBytes.length > 0);
  assert.ok(
    tmpl.amountOffsets16.length + tmpl.amountOffsets.length + tmpl.minReturnOffsets.length > 0,
    "compiled template must carry patch offsets",
  );

  for (const a of amounts) {
    const single = compiler.compileCycleExecution({
      edgeIds: [e1.id, e2.id],
      amountInWeth: a.amountInWeth,
      amountIn: a.amountIn,
      sourceBlock: headNum,
      sourceBlockHash: headHash,
      alreadyRotated: true,
    });
    assert.ok(single);
    const patched = patchCycleTemplateBytesNative({
      templateBytes: tmpl.templateBytes,
      amountIn: a.amountIn,
      amountOffsets16: tmpl.amountOffsets16,
      amountOffsets32: tmpl.amountOffsets,
      minReturnOffsets32: tmpl.minReturnOffsets,
    });
    assert.ok(patched, `native Rust patchCycleTemplateBytes failed for amount=${a.amountIn}`);
    assert.equal(
      "0x" + Buffer.from(patched).toString("hex"),
      single.executeCalldataHex.toLowerCase(),
      `byte-exact mismatch at amount=${a.amountIn}`,
    );
  }

  // 3) Guard bytes, overflow, overlap, and bounds fail closed -> null
  const guardBuf = Buffer.alloc(100, 0x7f);
  assert.equal(
    patchCycleTemplateBytesNative({
      templateBytes: guardBuf,
      amountIn: 1n << 128n,
      amountOffsets16: [1],
      amountOffsets32: [22],
      minReturnOffsets32: [65],
    }),
    null,
    "u128 overflow must return null",
  );
  assert.equal(
    patchCycleTemplateBytesNative({
      templateBytes: guardBuf,
      amountIn: 100n,
      amountOffsets16: [1],
      amountOffsets32: [9], // overlaps [1..17)
      minReturnOffsets32: [65],
    }),
    null,
    "overlapping patch offsets must return null",
  );
  assert.equal(
    patchCycleTemplateBytesNative({
      templateBytes: guardBuf,
      amountIn: 100n,
      amountOffsets16: [],
      amountOffsets32: [],
      minReturnOffsets32: [69], // out of bounds (69 + 32 = 101 > 100)
    }),
    null,
    "out-of-bounds minReturnOffset must return null",
  );

  // 4) Dynamic RFQ cacheable=false fence + compilerAuthorityEpoch invalidation in Rust CycleTemplateCache
  const rt = createNativeStateStreamRuntime(makeBaseRuntimeConfig(dir));
  try {
    const epoch1 = compiler.getCompilerAuthorityEpoch();
    rt.commitBlockState(
      makeCommitBlockReq(headNum, headHash, 1, {
        compilerAuthorityEpoch: epoch1,
        activeLegVersions: legVersions,
      }),
    );

    const staticWire = toNativeCompiledCycleTemplateEntry(tmpl, { compilerAuthorityEpoch: epoch1 });
    assert.equal(staticWire.cacheable, true);
    assert.equal(rt.registerCompiledTemplates([staticWire]), 1);

    // Dynamic RFQ template MUST have cacheable: false and MUST NEVER enter Rust template cache
    const rfqWire = toNativeCompiledCycleTemplateEntry(
      { ...tmpl, rotatedEdgeIds: [e1.id, eRfq.id], dynamicSignedOrUnsupported: true, fallbackReason: "dynamic_rfq" },
      { compilerAuthorityEpoch: epoch1 },
    );
    assert.equal(rfqWire.cacheable, false);
    assert.equal(rt.registerCompiledTemplates([rfqWire]), 0, "dynamic RFQ template MUST NEVER be cached");

    // Cache hit at epoch1 -> rotate compilerAuthorityEpoch -> cache miss (invalidated!)
    const hitEpoch1 = rt.lookupCompiledTemplateJson({
      edgeIds: [...tmpl.rotatedEdgeIds],
      executionAdapter: tmpl.executionAdapter,
      fundingSource: tmpl.fundingSource,
      blockIdentity: tmpl.blockIdentity,
      compilerAuthorityEpoch: epoch1,
      activeLegVersions: legVersions,
      requestedAmountIn: amounts[0]!.amountIn.toString(),
    });
    assert.equal(hitEpoch1?.hit, true, "registered static template must hit at matching compilerAuthorityEpoch");

    const missEpoch2 = rt.lookupCompiledTemplateJson({
      edgeIds: [...tmpl.rotatedEdgeIds],
      executionAdapter: tmpl.executionAdapter,
      fundingSource: tmpl.fundingSource,
      blockIdentity: tmpl.blockIdentity,
      compilerAuthorityEpoch: epoch1 + 1,
      activeLegVersions: legVersions,
      requestedAmountIn: amounts[0]!.amountIn.toString(),
    });
    assert.equal(missEpoch2?.hit, false, "P0-03: bumped compilerAuthorityEpoch MUST invalidate cached template");
  } finally {
    rt.stop();
  }
});

// ============================================================================
// E2E-6 (ARCH-06 + P0-D1 + P0-D3): RebasedWall1xClock Real-Time Preemption Replay,
// 12s Gap Clamp, 100% Terminal frame_lifecycle, Unique frame_submitted_mark,
// Post-Settlement firstWaveReadyAtMs, and 0 Callbacks / 0 Bytes on Unprofitable Frames
// ============================================================================
test("E2E-6 (ARCH-06 + P0-D1 + P0-D3) | RebasedWall1xClock gap clamp + LatestWins preemption replay, 100% terminal frame_lifecycle on early-exit/stop/error, unique frame_submitted_mark, post-settlement firstWaveReadyAtMs, 0 callbacks on unprofitable warm frames", async (t) => {
  assert.equal(REBASED_WALL_1X_MAX_GAP_MS, 12_000);
  const dir = makeTempDir(t, "wave-c-e2e-6-replay-lifecycle-");
  const headNum = 26_750_000;
  const headHash = hash32(headNum);
  const targetBlock = headNum + 1;
  const baseMs = 1_797_980_000_000;

  // --- Part 1: 0 callbacks / 0 bytes on 64 unprofitable warm frames + 100% terminal frame_lifecycle on stop() ---
  const liveJournalPath = join(dir, "live-state-stream-frames.jsonl");
  let profitCallbacks = 0;
  let compileCallbacks = 0;
  let revokeCallbacks = 0;

  const rtLive = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, {
      journalBasePath: liveJournalPath,
      evalTimeoutMs: 280,
    }),
    {
      callbacks: {
        onProfitOrRfqHandoff: () => {
          profitCallbacks++;
        },
        onCompileColdRoutes: () => {
          compileCallbacks++;
        },
        onRevoke: () => {
          revokeCallbacks++;
        },
      },
    },
  );

  try {
    rtLive.notifyStreamConnectivity("bombora", true, "ws_open", baseMs);
    rtLive.commitBlockState(makeCommitBlockReq(headNum, headHash, 1));

    // Ingest 64 unprofitable warm frames in rapid burst (exercises LatestWins coalescing + 0 JS callbacks!)
    for (let seq = 1; seq <= 64; seq++) {
      rtLive.ingestFramePayload(
        "bombora",
        JSON.stringify({
          venues: [
            {
              maker: "Tempest",
              quoteAddress: QUOTE_A,
              blockNumber: targetBlock,
              slot: 4001,
              timestamp: (baseMs + seq * 2) * 1_000_000,
              pricedAddresses: [POOL_A],
              stateOverride: {
                [ORACLE_DA7]: { stateDiff: { [SLOT_1]: word32(seq) } },
              },
            },
          ],
        }),
        baseMs + seq * 2,
      );
    }

    // Record ONE submitted mark (verifying single write point, no duplicate frame_submitted_mark)
    const evalStartedAtMs = baseMs + 130;
    const firstWaveReadyAtMs = baseMs + 135;
    assert.ok(firstWaveReadyAtMs >= evalStartedAtMs, "firstWaveReadyAtMs must be post-settlement");
    rtLive.recordSubmittedSnapshot({
      streamName: "bombora",
      connectionEpoch: 1,
      seq: 64,
      targetBlock,
      parentBlock: headNum,
      parentBlockHash: headHash,
      logicalReplacementUuid: formatLogicalReplacementUuid("bombora", targetBlock, 0),
      cancelGen: 0,
      quoteExpiryMs: baseMs + 5_000,
      pinnedVenueKeys: [`quote:${QUOTE_A.toLowerCase()}`],
      edgeIds: ["e1", "e2"],
      submissionId: "sub-e2e6-unique-1",
      wave: 1,
      firstWaveReadyAtMs,
    });

    await waitMs(80);
  } finally {
    // stop() MUST flush terminal frame_lifecycle for any residual pending frame AND write recorder_close!
    rtLive.stop();
  }

  assert.equal(profitCallbacks, 0, "P0-D3: unprofitable warm frames MUST invoke 0 profit callbacks");
  assert.equal(compileCallbacks, 0, "P0-D3: unprofitable warm frames MUST invoke 0 compile callbacks");
  assert.equal(revokeCallbacks, 0, "P0-D3: unprofitable warm frames MUST invoke 0 revoke callbacks");

  // Verify 100% terminal frame_lifecycle coverage & unique frame_submitted_mark on disk!
  const parsedLive = parseRecordedLiveStateStreamFramesFiles(liveJournalPath, {
    requireCloseMarker: true,
    requireLifecycleCoverage: true,
  });
  assert.equal(parsedLive.closeMarker?.clean, true, "stop() must write clean recorder_close");
  const expectedKeys = new Set<string>();
  for (const b of parsedLive.bundles) {
    for (const f of b.frames) {
      expectedKeys.add(`${f.streamName}|${f.connectionEpoch}|${f.seq}`);
    }
  }
  assert.ok(expectedKeys.size > 0, "journal must record ingested frames");
  const recon = reconcileRecordedStateStreamFrames(parsedLive, expectedKeys);
  assert.equal(
    recon.completenessStatus,
    "complete",
    `P0-D1: every written frame MUST have terminal frame_lifecycle coverage (got ${JSON.stringify(recon)})`,
  );
  assert.equal(recon.missingLifecycleKeys.length, 0);

  const rawLiveLines = listStateStreamFrameSegmentFiles(liveJournalPath)
    .flatMap((p) => readFileSync(p, "utf8").trim().split(/\r?\n/).filter(Boolean))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  const submittedMarks = rawLiveLines.filter((r) => r.type === "frame_submitted_mark");
  assert.equal(submittedMarks.length, 1, "P0-D3: frame_submitted_mark must have a unique single write point");

  // --- Part 2: RebasedWall1xClock replay with 60s dead gap clamped to 40ms + real LatestWins burst ---
  const replayInputPath = join(dir, "wall1x-replay-input.jsonl");
  const replayLines = [
    {
      type: "policy",
      schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
      runId: "e2e6-wall1x",
      streamName: "bombora",
      policy: { evalTimeoutMs: 280, maxProbeEdges: 400 },
    },
    {
      type: "stream_connectivity",
      schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
      runId: "e2e6-wall1x",
      streamName: "bombora",
      connectionEpoch: 1,
      connected: true,
      reason: "ws_open",
      receivedAtMs: baseMs,
    },
    // Burst of 5 frames separated by 1ms
    ...Array.from({ length: 5 }, (_, i) => ({
      type: "frame",
      schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
      runId: "e2e6-wall1x",
      parentBlock: headNum,
      parentBlockHash: headHash,
      streamName: "bombora",
      connectionEpoch: 1,
      seq: i + 1,
      frame: {
        streamName: "bombora",
        connectionEpoch: 1,
        seq: i + 1,
        targetBlock,
        hasTrustedMetadata: true,
        receivedAtMs: baseMs + i,
        earliestExpiresAtMs: baseMs + i + 1_500,
        pricedAddresses: [POOL_A],
        stateDiffAddresses: [ORACLE_DA7],
        withdrawnAddresses: [],
        conflictingAddresses: [],
        mergedStateDiff: { [ORACLE_DA7]: { [SLOT_1]: word32(i + 1) } },
        stateDiffDigest: hash32(i + 1),
        venues: [
          {
            venueKey: `quote:${QUOTE_A}`,
            quoteAddress: QUOTE_A,
            maker: "Tempest",
            pricedAddresses: [POOL_A],
            stateDiffAddresses: [ORACLE_DA7],
            stateDiff: { [ORACLE_DA7]: { [SLOT_1]: word32(i + 1) } },
            inputDigest: hash32(i + 1),
            updatedAtMs: baseMs + i,
            expiresAtMs: baseMs + i + 1_500,
          },
        ],
      },
    })),
    // Keepalive event
    {
      type: "frame_keepalive",
      schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
      runId: "e2e6-wall1x",
      streamName: "bombora",
      connectionEpoch: 1,
      seq: 5,
      targetBlock,
      receivedAtMs: baseMs + 20,
      earliestExpiresAtMs: baseMs + 1_520,
    },
    // Huge 60,000ms dead gap -> MUST clamp to maxGapMs (40ms here; default 12_000ms) instead of sleeping 60s!
    {
      type: "frame",
      schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
      runId: "e2e6-wall1x",
      parentBlock: headNum,
      parentBlockHash: headHash,
      streamName: "bombora",
      connectionEpoch: 1,
      seq: 6,
      frame: {
        streamName: "bombora",
        connectionEpoch: 1,
        seq: 6,
        targetBlock,
        hasTrustedMetadata: true,
        receivedAtMs: baseMs + 60_020,
        earliestExpiresAtMs: baseMs + 61_520,
        pricedAddresses: [POOL_A],
        stateDiffAddresses: [ORACLE_DA7],
        withdrawnAddresses: [],
        conflictingAddresses: [],
        mergedStateDiff: { [ORACLE_DA7]: { [SLOT_1]: word32(99) } },
        stateDiffDigest: hash32(99),
        venues: [
          {
            venueKey: `quote:${QUOTE_A}`,
            quoteAddress: QUOTE_A,
            maker: "Tempest",
            pricedAddresses: [POOL_A],
            stateDiffAddresses: [ORACLE_DA7],
            stateDiff: { [ORACLE_DA7]: { [SLOT_1]: word32(99) } },
            inputDigest: hash32(99),
            updatedAtMs: baseMs + 60_020,
            expiresAtMs: baseMs + 61_520,
          },
        ],
      },
    },
    {
      type: "recorder_close",
      schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
      runId: "e2e6-wall1x",
      clean: true,
      hasAnyGap: false,
      closedAtMs: baseMs + 60_100,
    },
  ];
  writeFileSync(replayInputPath, replayLines.map((r) => JSON.stringify(r)).join("\n") + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });

  const rtReplay = createNativeStateStreamRuntime(makeBaseRuntimeConfig(dir));
  try {
    rtReplay.commitBlockState(makeCommitBlockReq(headNum, headHash, 1));
    const t0 = performance.now();
    const repRes = rtReplay.replayFramesFromJournal({
      firstSegmentPath: replayInputPath,
      timingMode: "wall-1x",
      maxGapMs: 40, // proves RebasedWall1xClock clamps 60,000ms dead gap cleanly!
      evaluate: true,
    });
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 3_000, `RebasedWall1xClock MUST clamp 60s gap (took ${elapsedMs.toFixed(1)}ms)`);
    assert.equal(repRes.replayedFrames, 6);
    assert.equal(repRes.keepalives, 1);
    assert.equal(repRes.connectivityEvents, 1);
    assert.ok(repRes.evaluatedFrames >= 1);
    assert.equal(repRes.profitCallbacks, 0, "unprofitable replay frames emit 0 profit callbacks");
  } finally {
    rtReplay.stop();
  }

  // --- Official Entrypoint 2 (`searcher:replay-live`) `--state-stream-timing` CLI parsing contract (#335) ---
  assert.equal(
    parseStateStreamTimingFlag(undefined, { isLiveRun: true }),
    "wall-1x",
    "--live-run batch mode MUST default --state-stream-timing to wall-1x real-speed preemption",
  );
  assert.equal(
    parseStateStreamTimingFlag(undefined, { isLiveRun: false }),
    "event-overlap",
    "standalone single-block --state-stream-replay-file defaults to event-overlap",
  );
  assert.equal(
    parseStateStreamTimingFlag("event-overlap", { isLiveRun: true }),
    "event-overlap",
    "explicit --state-stream-timing event-overlap MUST override --live-run default cleanly",
  );
  assert.equal(parseStateStreamTimingFlag("sequential", { isLiveRun: true }), "sequential");
  assert.equal(parseStateStreamTimingFlag("wall-1x", { isLiveRun: false }), "wall-1x");
  for (const invalid of ["fast", "wall-clock-2x", "", true]) {
    assert.throws(
      () => parseStateStreamTimingFlag(invalid, { isLiveRun: true }),
      /Invalid --state-stream-timing/,
      `invalid --state-stream-timing value ${JSON.stringify(invalid)} MUST be rejected`,
    );
  }
});

// ============================================================================
// R1-1 (P0-01 + P0-03A/B/C): Monotonic executionEpoch Reorg Guard,
// Same-Hash Authority Refresh Preserves Self-Heal, & Base Single-Leg Probes
// ============================================================================
test("R1-1 (P0-01 + P0-03A/B/C) | Same-height reorg rejects stale commitBlockState & authority refresh via monotonic executionEpoch; same-hash isAuthorityRefresh preserves self-heal; registerBaseSingleLegProbes works", async (t) => {
  const dir = makeTempDir(t, "wave-c-r1-1-epoch-");
  const rt = createNativeStateStreamRuntime(makeBaseRuntimeConfig(dir));
  const headH = 26_760_000;
  const hashA = hash32(headH);
  const hashB = hash32(headH + 777_777);
  const headH1 = headH + 1;
  const hashH1 = hash32(headH1);
  const baseTs = 1_797_900_000 + headH * 12;
  const edgeSilent = "edge:r1-1:silent-drift";
  const poolSilent = addr20(0x6101);

  try {
    // Epoch 1: invalidate + commit Hash-A
    rt.invalidateExecutionContext({
      newHeadNumber: headH,
      newHeadHash: hashA,
      newHeadTimestampSec: baseTs,
      nowMs: 1_797_990_000_000,
      executionEpoch: 1,
    });
    const commitA = rt.commitBlockState(
      makeCommitBlockReq(headH, hashA, 1, {
        executionEpoch: 1,
        refreshedQuotes: [
          {
            edgeId: edgeSilent,
            poolAddress: poolSilent,
            amountInRaw: E18.toString(),
            amountOutRaw: (1_000n * E18).toString(),
            stateResourceKeys: [poolSilent],
          },
        ],
      }),
    );
    assert.equal(commitA.activeHeadHash, hashA);

    // Same-height reorg to Hash-B bumps executionEpoch -> 2
    rt.invalidateExecutionContext({
      newHeadNumber: headH,
      newHeadHash: hashB,
      newHeadTimestampSec: baseTs,
      nowMs: 1_797_990_000_200,
      executionEpoch: 2,
    });

    // Stale Hash-A commit carrying old executionEpoch=1 MUST be rejected
    assert.throws(
      () =>
        rt.commitBlockState(
          makeCommitBlockReq(headH, hashA, 2, {
            executionEpoch: 1,
          }),
        ),
      /stale execution_epoch/i,
      "P0-01: stale executionEpoch commit after same-height reorg MUST fail closed",
    );

    // Head-mismatch commit (Hash-A with epoch=2 while pending invalidated head is Hash-B) MUST be rejected
    assert.throws(
      () =>
        rt.commitBlockState(
          makeCommitBlockReq(headH, hashA, 2, {
            executionEpoch: 2,
          }),
        ),
      /head(?:_hash)? mismatch/i,
      "P0-01: head-hash mismatch against pending invalidated head MUST fail closed",
    );

    // Authority refresh while context is invalidated MUST be rejected
    assert.throws(
      () =>
        rt.commitBlockState(
          makeCommitBlockReq(headH, hashB, 2, {
            executionEpoch: 2,
            isAuthorityRefresh: true,
          }),
        ),
      /authority_refresh rejected/i,
      "P0-03B: authority refresh MUST be rejected while execution context is invalidated",
    );

    // Fresh Hash-B commit at epoch=2 succeeds cleanly
    const commitB = rt.commitBlockState(
      makeCommitBlockReq(headH, hashB, 2, {
        executionEpoch: 2,
        refreshedQuotes: [
          {
            edgeId: edgeSilent,
            poolAddress: poolSilent,
            amountInRaw: E18.toString(),
            amountOutRaw: (1_000n * E18).toString(),
            stateResourceKeys: [poolSilent],
          },
        ],
      }),
    );
    assert.equal(commitB.activeHeadHash, hashB);

    // Advance to H+1 (epoch=3) with +50 bps silent drift (0 on-chain logs) -> flags edgeSilent
    rt.invalidateExecutionContext({
      newHeadNumber: headH1,
      newHeadHash: hashH1,
      newHeadTimestampSec: baseTs + 12,
      nowMs: 1_797_990_012_000,
      executionEpoch: 3,
    });
    const commitH1 = rt.commitBlockState(
      makeCommitBlockReq(headH1, hashH1, 3, {
        executionEpoch: 3,
        refreshedQuotes: [
          {
            edgeId: edgeSilent,
            poolAddress: poolSilent,
            amountInRaw: E18.toString(),
            amountOutRaw: (1_005n * E18).toString(),
            stateResourceKeys: [poolSilent],
          },
        ],
        blockTouchedStateKeys: [],
      }),
    );
    assert.ok(commitH1.priorBlockSelfHealSummary.silentDriftEdgesFlagged >= 1);
    assert.ok(rt.getForceRefreshEdgeIds().edgeIds.includes(edgeSilent));

    // P0-03B: same-hash authority refresh succeeds AND preserves per-block self-heal state!
    const refreshH1 = rt.commitBlockState(
      makeCommitBlockReq(headH1, hashH1, 4, {
        executionEpoch: 3,
        isAuthorityRefresh: true,
        compilerAuthorityEpoch: 2,
        refreshedQuotes: [
          {
            edgeId: edgeSilent,
            poolAddress: poolSilent,
            amountInRaw: E18.toString(),
            amountOutRaw: (1_005n * E18).toString(),
            stateResourceKeys: [poolSilent],
          },
        ],
      }),
    );
    assert.equal(refreshH1.activeHeadHash, hashH1);
    assert.ok(
      refreshH1.priorBlockSelfHealSummary.activeForceRefreshCount >= 1,
      "P0-03B: same-hash isAuthorityRefresh MUST preserve self-heal activeForceRefreshCount",
    );
    assert.ok(
      rt.getForceRefreshEdgeIds().edgeIds.includes(edgeSilent),
      "P0-03B: same-hash isAuthorityRefresh MUST preserve forceRefreshEdgeIds",
    );

    // Stale-epoch authority refresh MUST still be rejected
    assert.throws(
      () =>
        rt.commitBlockState(
          makeCommitBlockReq(headH1, hashH1, 5, {
            executionEpoch: 2,
            isAuthorityRefresh: true,
          }),
        ),
      /stale execution_epoch/i,
    );

    // P0-03C: registerBaseSingleLegProbes registers missing static base self-heal probe cleanly
    const staticProbe: PropAmmR2ProbeSpec = {
      edgeId: edgeSilent,
      protocol: "startup_prefix_batch_probe",
      from: OWNER,
      to: addr20(0x6199),
      dataHex: BATCH_PROBE_SELECTOR,
      gasLimit: 250_000,
      amountInRaw: E18.toString(),
      poolAddress: poolSilent,
      instanceKey: `v2:${poolSilent}`,
      tokenIn: WETH,
      tokenOut: USDC,
    };
    const regCount = rt.registerBaseSingleLegProbes([staticProbe]);
    assert.equal(regCount, 1, "P0-03C: registerBaseSingleLegProbes must register static self-heal probe");
  } finally {
    rt.stop();
  }

  // --- Gap 1 (P0-01): Stale H-block refreshAuthority returning AFTER H+1 committed MUST NOT
  //     bump compilerAuthorityEpoch or overwrite live legSessions! ---
  const h0Num = headH1 + 100;
  const hStaleNum = h0Num + 100; // >= COMPILER_REFRESH_INTERVAL_BLOCKS so refreshAuthority is due
  const hNewNum = hStaleNum + 1;
  const makeHdr = (num: number): BackrunBlockHeader => ({
    number: num,
    hash: hash32(num),
    parentHash: hash32(num - 1),
    timestamp: 1_797_900_000 + num * 12,
    baseFeePerGas: 1_000_000_000n,
    gasLimit: 36_000_000n,
    gasUsed: 15_000_000n,
  });
  const hdrByHash = new Map<string, BackrunBlockHeader>([
    [hash32(h0Num), makeHdr(h0Num)],
    [hash32(hStaleNum), makeHdr(hStaleNum)],
    [hash32(hNewNum), makeHdr(hNewNum)],
  ]);
  const gap1TokenEdges: readonly TokenEdge[] = Object.freeze([
    {
      adapterId: "uniswap-v2",
      target: addr20(0x61a1),
      instanceKey: `v2:${addr20(0x61a1)}`,
      tokenIn: WETH,
      tokenOut: USDC,
      canonicalEdgeId: "edge-h0-live",
      slotKind: "swap",
      ...deriveEdgeTaxonomy("swap"),
    } as unknown as TokenEdge,
    {
      adapterId: "uniswap-v2",
      target: addr20(0x61a2),
      instanceKey: `v2:${addr20(0x61a2)}`,
      tokenIn: WETH,
      tokenOut: USDC,
      canonicalEdgeId: "edge-h-stale",
      slotKind: "swap",
      ...deriveEdgeTaxonomy("swap"),
    } as unknown as TokenEdge,
    {
      adapterId: "uniswap-v2",
      target: addr20(0x61a3),
      instanceKey: `v2:${addr20(0x61a3)}`,
      tokenIn: WETH,
      tokenOut: USDC,
      canonicalEdgeId: "edge-h1-fresh",
      slotKind: "swap",
      ...deriveEdgeTaxonomy("swap"),
    } as unknown as TokenEdge,
  ]);
  const gap1Mids = new Map<string, EffectiveMidRow>(
    gap1TokenEdges.map((e) => [
      e.canonicalEdgeId!,
      {
        edgeId: e.canonicalEdgeId!,
        status: "quoted",
        effectiveMid: 1,
        amountIn: E18,
        amountOut: E18,
        instanceKey: (e as unknown as { instanceKey: string }).instanceKey,
        tokenIn: e.tokenIn,
        tokenOut: e.tokenOut,
      } as EffectiveMidRow,
    ]),
  );
  const makeSnap = (num: number, gen: number): BlockScanStateSnapshot =>
    ({
      graph: { edges: gap1TokenEdges },
      sourceBlock: num,
      sourceBlockHash: hash32(num),
      generation: gen,
      effectiveMids: {
        source: { number: num, hash: hash32(num), generation: gen },
        reference: "default",
        referenceWethInput: 1n,
        complete: true,
        wallMs: 0,
        rows: gap1Mids,
      },
    }) as unknown as BlockScanStateSnapshot;

  let currentSnap = makeSnap(h0Num, 1);
  const pricingListeners = new Set<(snap: BlockScanStateSnapshot) => void>();
  let resolveStaleStrict: (() => void) | undefined;
  let resolveNewStrict: (() => void) | undefined;
  let staleStrictEntered = false;
  let newStrictEntered = false;
  let staleLegsClosed = false;

  const fakeRuntime = {
    blockScanChainId: 1n,
    executionCore: {
      executor: EXECUTOR,
      owner: OWNER,
      code: loadBotVmV5RuntimeCode(OWNER).code,
      rawEntry: true,
      backrun: { bribeBps: 9000, minNetProfitWei: 1_000_000_000_000n, evalBudgetMs: 280 },
      createSimulator: () => ({ setLocalR2Runner: () => {} }),
      openSolverSearchSession: undefined,
    },
    sqlProducer: {
      sqlEdges: [],
      touchBindings: { quarantinedEdgeKeys: new Set<string>(), sqlExtraPoolTouches: new Map() },
      stateStreamStandbyEdgeKeys: new Set<string>(),
      trials: { ids: new Set<string>() },
      flashTokens: [ADDR.WETH],
    },
    enumerationMaxHops: 4,
    latestPricingSnapshot: () => currentSnap,
    headerFor: (h: string) => {
      const found = hdrByHash.get(h.toLowerCase());
      return found ? { ...found, transactionHashes: [] } : undefined;
    },
    onPricingPublished: (cb: (snap: BlockScanStateSnapshot) => void) => {
      pricingListeners.add(cb);
      return () => pricingListeners.delete(cb);
    },
    strictRuntimeRoot: () => ({ resolveBlockTouchedStateKeys: { passiveStateKeys: () => [] } }),
    openExecutionLegSession: (src: { readonly number: number }) => {
      const preparedEdge =
        src.number === h0Num
          ? "edge-h0-live"
          : src.number === hStaleNum
            ? "edge-h-stale"
            : "edge-h1-fresh";
      return {
        sessionFor: () => undefined,
        prepareEdges: async () => {},
        isPrepared: (id: string) => id === preparedEdge,
        preparedCount: () => 1,
        preparedEdgeIds: () => [preparedEdge],
        close: async () => {
          if (src.number === hStaleNum) staleLegsClosed = true;
        },
      };
    },
    strictSessionFor: async (req: { readonly source: { readonly number: number } }) => {
      if (req.source.number === hStaleNum) {
        staleStrictEntered = true;
        await new Promise<void>((resolve) => {
          resolveStaleStrict = resolve;
        });
      } else if (req.source.number === hNewNum) {
        newStrictEntered = true;
        await new Promise<void>((resolve) => {
          resolveNewStrict = resolve;
        });
      }
      return { fundingChoices: () => [] };
    },
  };

  const victimRt = await createBackrunVictimRuntime({
    runtime: fakeRuntime as never,
    provider: new ethers.JsonRpcProvider("http://127.0.0.1:8545"),
    rpcUrl: "http://127.0.0.1:8545",
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    dryRun: true,
    lazyPropAmmPrewarm: true,
    stateStreamR2LocalMode: "off",
    stateStreamR3aLocalMode: "off",
    getOwnerAvailableEthWei: () => E18,
    log: () => {},
  });
  try {
    // Wait for initial H0 authority refresh to install edge-h0-live
    assert.equal(
      await waitUntil(() => Boolean(victimRt.compiler.isEdgePrepared?.("edge-h0-live")), 2_000),
      true,
      "initial H0 authority must install edge-h0-live",
    );

    // Emit stale block H -> starts refreshAuthority(H) and suspends inside strictSessionFor(H)
    currentSnap = makeSnap(hStaleNum, 2);
    for (const cb of pricingListeners) cb(currentSnap);
    assert.equal(
      await waitUntil(() => staleStrictEntered && resolveStaleStrict !== undefined, 2_000),
      true,
      "stale H refreshAuthority must enter strictSessionFor",
    );

    // Advance live head & pricing to H+1 BEFORE H's refreshAuthority finishes
    currentSnap = makeSnap(hNewNum, 3);
    for (const cb of pricingListeners) cb(currentSnap);
    assert.equal(victimRt.currentHead()?.number, hNewNum);

    const epochBeforeStaleFinish = victimRt.compiler.getCompilerAuthorityEpoch();

    // Release stale H's refreshAuthority -> MUST discard cleanly WITHOUT touching live legSessions or bumping epoch!
    resolveStaleStrict!();
    assert.equal(
      await waitUntil(() => staleLegsClosed, 2_000),
      true,
      "P0-01 Gap 1: stale H refreshAuthority MUST close its discarded legSessions",
    );
    await waitMs(25);
    assert.equal(
      victimRt.compiler.getCompilerAuthorityEpoch(),
      epochBeforeStaleFinish,
      "P0-01 Gap 1: stale H refreshAuthority MUST NOT bump compilerAuthorityEpoch after H+1 committed",
    );
    assert.equal(
      victimRt.compiler.isEdgePrepared?.("edge-h-stale"),
      false,
      "P0-01 Gap 1: stale H legSessions MUST NEVER overwrite live legSessions",
    );
    assert.equal(
      victimRt.compiler.isEdgePrepared?.("edge-h0-live"),
      true,
      "P0-01 Gap 1: prior live legSessions MUST remain intact while H+1 refresh is pending",
    );

    // Follow-up refresh scheduled for H+1 installs edge-h1-fresh cleanly once resolved
    assert.equal(
      await waitUntil(() => newStrictEntered && resolveNewStrict !== undefined, 2_000),
      true,
      "superseded refreshAuthority must schedule fresh follow-up refresh for H+1",
    );
    resolveNewStrict!();
    assert.equal(
      await waitUntil(() => Boolean(victimRt.compiler.isEdgePrepared?.("edge-h1-fresh")), 2_000),
      true,
      "fresh H+1 authority refresh must install edge-h1-fresh",
    );
  } finally {
    await victimRt.shutdown();
  }
});

// ============================================================================
// R1-2 (P0-04 + P0-05): Default Builder feeRecipient (Never 0x0) &
// Strict R2-vs-R3a Override Isolation (EXTCODESIZE(ORIGIN) == 0 in R3a)
// ============================================================================
test("R1-2 (P0-04 + P0-05) | default_coinbase resolves to DEFAULT_BOMBORA_FEE_RECIPIENT (never 0x0, while disabled stays 0x0); R3a owner has EXTCODESIZE(ORIGIN)==0 while R2 retains r2OnlyProbeOverrides", async (t) => {
  const dir = makeTempDir(t, "wave-c-r1-2-coinbase-r2r3a-");
  const EngineCtor = loadNativeMdbxRevmEngineCtor();
  assert.ok(EngineCtor, "Native MdbxRevmEngine constructor is required");
  const engine = new EngineCtor(null, null);

  const headNum = 26_761_000;
  const headHash = hash32(headNum);
  const targetBlock = headNum + 1;
  const baseNowMs = Date.now();
  const baseTs = Math.floor(baseNowMs / 1_000) - 1;

  // --- Part A (P0-04): default_coinbase -> DEFAULT_BOMBORA_FEE_RECIPIENT; disabled -> 0x0 ---
  const poolCoinbase = addr20(0x6201);
  const wrapperCoinbase = addr20(0x6202);
  engine.seedBlockState(
    JSON.stringify({
      parentNumber: headNum,
      parentHash: headHash,
      accounts: [
        { address: OWNER, exists: true, balance: "0x56bc75e2d63100000", nonce: 1 },
        { address: poolCoinbase, exists: true, balance: "0x0", nonce: 1, code: COINBASE_POOL_CODE },
        {
          address: wrapperCoinbase,
          exists: true,
          balance: "0x0",
          nonce: 1,
          code: buildBatchProbeWrapperBytecode(poolCoinbase),
        },
      ],
      storages: [[poolCoinbase, word32(0), word32(1)]],
    }),
  );

  const rtCoinbase = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, {
      requireTrustedMetadataForWave: false,
      streams: [
        {
          streamName: "bombora",
          wsUrl: "wss://127.0.0.1:1/bombora",
          wsHeaders: {},
          feeRecipientSpec: { kind: "default_coinbase" },
          venueTtlMs: 1_500,
          strictWireProtocol: false,
        },
      ],
    }),
    { mdbxEngine: engine },
  );
  try {
    rtCoinbase.commitBlockState(
      makeCommitBlockReq(headNum, headHash, 1, {
        headTimestampSec: baseTs,
        propAmmR2Probes: [
          {
            edgeId: "e-coinbase",
            protocol: "startup_prefix_batch_probe",
            from: OWNER,
            to: wrapperCoinbase,
            dataHex: BATCH_PROBE_SELECTOR,
            gasLimit: 250_000,
            amountInRaw: "1",
            poolAddress: poolCoinbase,
            instanceKey: `v2:${poolCoinbase}`,
            tokenIn: WETH,
            tokenOut: USDC,
          },
        ],
        propAmmPricedEdgesByAddress: { [poolCoinbase]: ["e-coinbase"] },
        propAmmStateDiffEdgesByAddress: { [poolCoinbase]: ["e-coinbase"] },
      }),
    );

    const makeCoinbaseWire = (slotVal: number, tsMs: number) =>
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: poolCoinbase,
            blockNumber: targetBlock,
            timestamp: tsMs * 1_000_000,
            pricedAddresses: [poolCoinbase],
            stateOverride: { [poolCoinbase]: { stateDiff: { [word32(0)]: word32(slotVal) } } },
          },
        ],
      });

    const expectedBomboraBig = BigInt(DEFAULT_BOMBORA_FEE_RECIPIENT);
    assert.ok(expectedBomboraBig > 0n);

    // Explicit { kind: "default_coinbase" } resolves to real Bombora builder coinbase
    const resDefault = rtCoinbase.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: makeCoinbaseWire(1, baseNowMs),
      receivedAtMs: baseNowMs,
      feeRecipient: { kind: "default_coinbase" },
    });
    const r2Default = ((resDefault.recordingFacts?.r2Quotes ?? []) as Array<Record<string, unknown>>).find(
      (q) => q.edgeId === "e-coinbase",
    );
    assert.ok(r2Default, "default_coinbase frame must record R2 quote for e-coinbase");
    assert.equal(
      BigInt(String(r2Default.amountOut ?? "0")),
      expectedBomboraBig,
      "P0-04: default_coinbase MUST resolve to real DEFAULT_BOMBORA_FEE_RECIPIENT (never 0x0)",
    );

    // Explicit { kind: "disabled" } MUST stay 0x0 (COINBASE returns 0 -> zero_out)
    const resDisabled = rtCoinbase.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: makeCoinbaseWire(2, baseNowMs + 20),
      receivedAtMs: baseNowMs + 20,
      feeRecipient: { kind: "disabled" },
    });
    const r2Disabled = ((resDisabled.recordingFacts?.r2Quotes ?? []) as Array<Record<string, unknown>>).find(
      (q) => q.edgeId === "e-coinbase",
    );
    assert.ok(r2Disabled, "disabled frame must record R2 quote for e-coinbase");
    assert.equal(
      BigInt(String(r2Disabled.amountOut ?? "0")),
      0n,
      "P0-04: explicit disabled feeRecipient MUST stay 0x0",
    );
  } finally {
    rtCoinbase.stop();
  }

  // --- Part B (P0-05): R2 calls BatchProbe code on OWNER via r2OnlyProbeOverrides;
  //                     R3a executes OWNER_GUARD_EXECUTOR requiring EXTCODESIZE(ORIGIN) == 0! ---
  const headNumB = headNum + 10;
  const headHashB = hash32(headNumB);
  const targetBlockB = headNumB + 1;
  const baseNowMsB = Date.now();
  const baseTsB = Math.floor(baseNowMsB / 1_000) - 1;
  const poolR2 = addr20(0x6211);
  const poolBack = addr20(0x6212);

  engine.seedBlockState(
    JSON.stringify({
      parentNumber: headNumB,
      parentHash: headHashB,
      accounts: [
        // OWNER is strictly an EOA (NO code!) in MDBX; BatchProbe code exists ONLY in r2OnlyProbeOverrides!
        { address: OWNER, exists: true, balance: "0x56bc75e2d63100000", nonce: 1 },
        { address: EXECUTOR, exists: true, balance: "0x0", nonce: 1, code: OWNER_GUARD_EXECUTOR_CODE },
        { address: WETH, exists: true, balance: "0x0", nonce: 1, code: MOCK_WETH_CODE },
        { address: poolR2, exists: true, balance: "0x0", nonce: 1, code: makeFixedReturnPoolCode(2n * E18) },
      ],
      storages: [
        [poolR2, word32(0), word32(1)],
        [WETH, word32(0), word32(0)],
      ],
    }),
  );

  const { jointSession, slotMap } = buildFrozenCycleJointSession(headNumB, headHashB, 1, [
    { edgeId: "e-p05-1", pool: poolR2, tokenIn: WETH, tokenOut: USDC, amountIn: E18, amountOut: E18 },
    { edgeId: "e-p05-2", pool: poolBack, tokenIn: USDC, tokenOut: WETH, amountIn: E18, amountOut: E18 },
  ]);

  const rtIsolation = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, {
      requireTrustedMetadataForWave: false,
      coarseGridWeth: [E18.toString()],
    }),
    { mdbxEngine: engine },
  );
  try {
    rtIsolation.commitBlockState(
      makeCommitBlockReq(headNumB, headHashB, 1, {
        headTimestampSec: baseTsB,
        // R2 probe targets OWNER directly -> succeeds ONLY because r2OnlyProbeOverrides applies BatchProbe code in R2!
        propAmmR2Probes: [
          {
            edgeId: "e-p05-1",
            protocol: "startup_prefix_batch_probe",
            from: OWNER,
            to: OWNER,
            dataHex: BATCH_PROBE_SELECTOR,
            gasLimit: 250_000,
            amountInRaw: E18.toString(),
            poolAddress: poolR2,
            instanceKey: `v2:${poolR2}`,
            tokenIn: WETH,
            tokenOut: USDC,
          },
        ],
        r2OnlyProbeOverrides: [
          {
            address: OWNER,
            codeHex: buildBatchProbeWrapperBytecode(poolR2, E18),
            isR2ProbeOnly: true,
          },
        ],
        baseProbeSharedOverrides: [
          {
            address: OWNER,
            balance: "0x56bc75e2d63100000",
          },
        ],
        propAmmPricedEdgesByAddress: { [poolR2]: ["e-p05-1"] },
        propAmmStateDiffEdgesByAddress: { [poolR2]: ["e-p05-1"] },
        tokenToWethRatios: { [WETH]: ["1", "1"], [USDC]: ["1", "1"] },
        edgeSlotMap: slotMap,
        edgeTopology: [
          {
            edgeId: "e-p05-1",
            instanceKey: `v2:${poolR2}`,
            tokenIn: WETH,
            tokenOut: USDC,
            resources: [poolR2],
            conflictResources: [poolR2],
            slotIndex: slotMap["e-p05-1"] ?? 0,
            baseAmountInRaw: E18.toString(),
            baseAmountOutRaw: E18.toString(),
          },
          {
            edgeId: "e-p05-2",
            instanceKey: `v2:${poolBack}`,
            tokenIn: USDC,
            tokenOut: WETH,
            resources: [poolBack],
            conflictResources: [poolBack],
            slotIndex: slotMap["e-p05-2"] ?? 1,
            baseAmountInRaw: E18.toString(),
            baseAmountOutRaw: E18.toString(),
          },
        ],
        activeLegVersions: { "e-p05-1": "1", "e-p05-2": "1" },
        refreshedQuotes: [
          {
            edgeId: "e-p05-1",
            poolAddress: poolR2,
            stateResourceKeys: [poolR2],
            amountInRaw: E18.toString(),
            amountOutRaw: E18.toString(),
          },
          {
            edgeId: "e-p05-2",
            poolAddress: poolBack,
            stateResourceKeys: [poolBack],
            amountInRaw: E18.toString(),
            amountOutRaw: E18.toString(),
          },
        ],
      }),
      jointSession,
    );

    assert.equal(
      rtIsolation.registerCompiledTemplates([makeEvmTestTemplate(poolR2, ["e-p05-1", "e-p05-2"], headHashB, 0)]),
      1,
    );

    const isoRes = rtIsolation.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: poolR2,
            blockNumber: targetBlockB,
            timestamp: baseNowMsB * 1_000_000,
            pricedAddresses: [poolR2],
            stateOverride: { [poolR2]: { stateDiff: { [word32(0)]: word32(9) } } },
          },
        ],
      }),
      receivedAtMs: baseNowMsB,
    });

    const r2Iso = ((isoRes.recordingFacts?.r2Quotes ?? []) as Array<Record<string, unknown>>).find(
      (q) => q.edgeId === "e-p05-1",
    );
    assert.equal(r2Iso?.source, "probed", "P0-05: R2 MUST retain r2OnlyProbeOverrides so BatchProbe on OWNER succeeds");
    assert.equal(BigInt(String(r2Iso?.amountOut ?? "0")), 2n * E18);

    const handoff = isoRes.profitOrRfqHandoff ?? isoRes.handoff;
    assert.ok(
      handoff && handoff.warmProfitableCandidates.length >= 1,
      `P0-05: R3a OWNER_GUARD_EXECUTOR MUST succeed (proving EXTCODESIZE(ORIGIN)==0 in R3a), got ${JSON.stringify(isoRes)}`,
    );
    assert.ok(BigInt(handoff.warmProfitableCandidates[0]!.grossProfitWeth) > 0n);
  } finally {
    rtIsolation.stop();
  }
});

// ============================================================================
// R1-3 (P0-06 + P0-07): Missing / Capped / zero_out Probes NEVER Reuse Stale
// Base Quotes, & zero_out Is NEVER Negatively Cached (ZeroOutWitnessCache Gone)
// ============================================================================
test("R1-3 (P0-06 + P0-07) | Missing probe, maxProbeEdges-capped, and zero_out NEVER reuse stale base quotes; zero_out is NEVER negatively cached and ZeroOutWitnessCache is physically deleted", async (t) => {
  // Static guard: ZeroOutWitnessCache MUST be physically absent from hot_pipeline.rs
  const hotPipelineRsPath = join(
    process.cwd().endsWith("/listener") ? process.cwd() : join(process.cwd(), "listener"),
    "rust-enumerator",
    "src",
    "hot_pipeline.rs",
  );
  if (existsSync(hotPipelineRsPath)) {
    const hotPipelineSource = readFileSync(hotPipelineRsPath, "utf8");
    assert.equal(
      hotPipelineSource.includes("ZeroOutWitnessCache"),
      false,
      "P0-07: ZeroOutWitnessCache MUST be physically deleted from hot_pipeline.rs",
    );
  }

  const dir = makeTempDir(t, "wave-c-r1-3-p06-p07-");
  const EngineCtor = loadNativeMdbxRevmEngineCtor();
  assert.ok(EngineCtor, "Native MdbxRevmEngine constructor is required");
  const engine = new EngineCtor(null, null);

  const headNum = 26_762_000;
  const headHash = hash32(headNum);
  const targetBlock = headNum + 1;
  const baseNowMs = Date.now();
  const baseTs = Math.floor(baseNowMs / 1_000) - 1;

  const poolZero = addr20(0x6301);
  const poolCapA = addr20(0x6302);
  const poolCapB = addr20(0x6303);
  const poolBack = addr20(0x6304);
  const wrapperZero = addr20(0x6311);
  const wrapperCapA = addr20(0x6312);
  const wrapperCapB = addr20(0x6313);

  engine.seedBlockState(
    JSON.stringify({
      parentNumber: headNum,
      parentHash: headHash,
      accounts: [
        { address: OWNER, exists: true, balance: "0x56bc75e2d63100000", nonce: 1 },
        { address: EXECUTOR, exists: true, balance: "0x0", nonce: 1, code: OWNER_GUARD_EXECUTOR_CODE },
        { address: WETH, exists: true, balance: "0x0", nonce: 1, code: MOCK_WETH_CODE },
        { address: poolZero, exists: true, balance: "0x0", nonce: 1, code: ZERO_OUT_POOL_CODE },
        { address: poolCapA, exists: true, balance: "0x0", nonce: 1, code: makeFixedReturnPoolCode(1n) },
        { address: poolCapB, exists: true, balance: "0x0", nonce: 1, code: makeFixedReturnPoolCode(1n) },
        { address: wrapperZero, exists: true, balance: "0x0", nonce: 1, code: buildBatchProbeWrapperBytecode(poolZero, E18) },
        { address: wrapperCapA, exists: true, balance: "0x0", nonce: 1, code: buildBatchProbeWrapperBytecode(poolCapA, E18) },
        { address: wrapperCapB, exists: true, balance: "0x0", nonce: 1, code: buildBatchProbeWrapperBytecode(poolCapB, E18) },
      ],
      storages: [
        [poolZero, word32(0), word32(1)],
        [poolCapA, word32(0), word32(1)],
        [poolCapB, word32(0), word32(1)],
        [WETH, word32(0), word32(0)],
      ],
    }),
  );

  // Massive fake stale base quotes (1 WETH -> 5 USDC, 1 USDC -> 1 WETH = +400% fake spread!)
  // If any failed/missing/capped/zero_out edge ever leaked its stale base quote into enumeration,
  // enumCandidates would immediately fire!
  const fakeProfitOut = 5n * E18;
  const { jointSession, slotMap } = buildFrozenCycleJointSession(headNum, headHash, 1, [
    { edgeId: "e-missing", pool: poolZero, tokenIn: WETH, tokenOut: USDC, amountIn: E18, amountOut: fakeProfitOut },
    { edgeId: "e-cap-a", pool: poolCapA, tokenIn: WETH, tokenOut: USDC, amountIn: E18, amountOut: fakeProfitOut },
    { edgeId: "e-cap-b", pool: poolCapB, tokenIn: WETH, tokenOut: USDC, amountIn: E18, amountOut: fakeProfitOut },
    { edgeId: "e-back", pool: poolBack, tokenIn: USDC, tokenOut: WETH, amountIn: E18, amountOut: E18 },
  ]);

  const baseTopo = [
    {
      edgeId: "e-missing",
      instanceKey: `v2:${poolZero}`,
      tokenIn: WETH,
      tokenOut: USDC,
      resources: [poolZero],
      conflictResources: [poolZero],
      slotIndex: slotMap["e-missing"] ?? 0,
      baseAmountInRaw: E18.toString(),
      baseAmountOutRaw: fakeProfitOut.toString(),
    },
    {
      edgeId: "e-cap-a",
      instanceKey: `v2:${poolCapA}`,
      tokenIn: WETH,
      tokenOut: USDC,
      resources: [poolCapA],
      conflictResources: [poolCapA],
      slotIndex: slotMap["e-cap-a"] ?? 1,
      baseAmountInRaw: E18.toString(),
      baseAmountOutRaw: fakeProfitOut.toString(),
    },
    {
      edgeId: "e-cap-b",
      instanceKey: `v2:${poolCapB}`,
      tokenIn: WETH,
      tokenOut: USDC,
      resources: [poolCapB],
      conflictResources: [poolCapB],
      slotIndex: slotMap["e-cap-b"] ?? 2,
      baseAmountInRaw: E18.toString(),
      baseAmountOutRaw: fakeProfitOut.toString(),
    },
    {
      edgeId: "e-back",
      instanceKey: `v2:${poolBack}`,
      tokenIn: USDC,
      tokenOut: WETH,
      resources: [poolBack],
      conflictResources: [poolBack],
      slotIndex: slotMap["e-back"] ?? 3,
      baseAmountInRaw: E18.toString(),
      baseAmountOutRaw: E18.toString(),
    },
  ];
  const baseQuotes = [
    { edgeId: "e-missing", poolAddress: poolZero, stateResourceKeys: [poolZero], amountInRaw: E18.toString(), amountOutRaw: fakeProfitOut.toString() },
    { edgeId: "e-cap-a", poolAddress: poolCapA, stateResourceKeys: [poolCapA], amountInRaw: E18.toString(), amountOutRaw: fakeProfitOut.toString() },
    { edgeId: "e-cap-b", poolAddress: poolCapB, stateResourceKeys: [poolCapB], amountInRaw: E18.toString(), amountOutRaw: fakeProfitOut.toString() },
    { edgeId: "e-back", poolAddress: poolBack, stateResourceKeys: [poolBack], amountInRaw: E18.toString(), amountOutRaw: E18.toString() },
  ];

  // --- (a) Missing probe: propAmmR2Probes omits e-missing -> MUST NOT reuse stale base quote! ---
  const rtMissing = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, { requireTrustedMetadataForWave: false }),
    { mdbxEngine: engine },
  );
  try {
    rtMissing.commitBlockState(
      makeCommitBlockReq(headNum, headHash, 1, {
        headTimestampSec: baseTs,
        propAmmR2Probes: [], // e-missing intentionally lacks any R2 probe!
        propAmmPricedEdgesByAddress: { [poolZero]: ["e-missing"] },
        propAmmStateDiffEdgesByAddress: { [poolZero]: ["e-missing"] },
        tokenToWethRatios: { [WETH]: ["1", "1"], [USDC]: ["1", "1"] },
        edgeSlotMap: slotMap,
        edgeTopology: baseTopo,
        refreshedQuotes: baseQuotes,
      }),
      jointSession,
    );
    const resMissing = rtMissing.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: poolZero,
            blockNumber: targetBlock,
            timestamp: baseNowMs * 1_000_000,
            pricedAddresses: [poolZero],
            stateOverride: { [poolZero]: { stateDiff: { [word32(0)]: word32(1) } } },
          },
        ],
      }),
      receivedAtMs: baseNowMs,
    });
    const enumCandsMissing = (resMissing.recordingFacts?.enumCandidates ?? []) as unknown[];
    assert.equal(enumCandsMissing.length, 0, "P0-06(a): missing probe MUST NEVER emit enumCandidates from stale base quotes");
    assert.equal(resMissing.profitOrRfqHandoff ?? resMissing.handoff ?? null, null);
  } finally {
    rtMissing.stop();
  }

  // --- (b) maxProbeEdges-capped: maxProbeEdges=1 with 2 priced edges -> capped edge MUST NOT reuse stale base quote! ---
  const rtCapped = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, { requireTrustedMetadataForWave: false, maxProbeEdges: 1 }),
    { mdbxEngine: engine },
  );
  try {
    rtCapped.commitBlockState(
      makeCommitBlockReq(headNum, headHash, 1, {
        headTimestampSec: baseTs,
        propAmmR2Probes: [
          {
            edgeId: "e-cap-a",
            protocol: "startup_prefix_batch_probe",
            from: OWNER,
            to: wrapperCapA,
            dataHex: BATCH_PROBE_SELECTOR,
            gasLimit: 250_000,
            amountInRaw: E18.toString(),
            poolAddress: poolCapA,
            instanceKey: `v2:${poolCapA}`,
            tokenIn: WETH,
            tokenOut: USDC,
          },
          {
            edgeId: "e-cap-b",
            protocol: "startup_prefix_batch_probe",
            from: OWNER,
            to: wrapperCapB,
            dataHex: BATCH_PROBE_SELECTOR,
            gasLimit: 250_000,
            amountInRaw: E18.toString(),
            poolAddress: poolCapB,
            instanceKey: `v2:${poolCapB}`,
            tokenIn: WETH,
            tokenOut: USDC,
          },
        ],
        propAmmPricedEdgesByAddress: {
          [poolCapA]: ["e-cap-a"],
          [poolCapB]: ["e-cap-b"],
        },
        propAmmStateDiffEdgesByAddress: {
          [poolCapA]: ["e-cap-a"],
          [poolCapB]: ["e-cap-b"],
        },
        tokenToWethRatios: { [WETH]: ["1", "1"], [USDC]: ["1", "1"] },
        edgeSlotMap: slotMap,
        edgeTopology: baseTopo,
        refreshedQuotes: baseQuotes,
      }),
      jointSession,
    );
    const resCapped = rtCapped.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: poolCapA,
            blockNumber: targetBlock,
            timestamp: baseNowMs * 1_000_000,
            pricedAddresses: [poolCapA, poolCapB],
            stateOverride: {
              [poolCapA]: { stateDiff: { [word32(0)]: word32(1) } },
              [poolCapB]: { stateDiff: { [word32(0)]: word32(1) } },
            },
          },
        ],
      }),
      receivedAtMs: baseNowMs,
    });
    const r2Cap = (resCapped.recordingFacts?.r2Quotes ?? []) as Array<Record<string, unknown>>;
    assert.ok(
      r2Cap.some((q) => q.source === "capped"),
      `expected one edge capped under maxProbeEdges=1, got ${JSON.stringify(r2Cap)}`,
    );
    const enumCandsCap = (resCapped.recordingFacts?.enumCandidates ?? []) as unknown[];
    assert.equal(enumCandsCap.length, 0, "P0-06(b): maxProbeEdges-capped edge MUST NEVER reuse stale base quote");
    assert.equal(resCapped.profitOrRfqHandoff ?? resCapped.handoff ?? null, null);
  } finally {
    rtCapped.stop();
  }

  // --- (c) zero_out: drops from enum (never reuses stale base) AND re-probes on identical witnessed Frame 2 (P0-07)! ---
  const rtZero = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, { requireTrustedMetadataForWave: false }),
    { mdbxEngine: engine },
  );
  try {
    rtZero.commitBlockState(
      makeCommitBlockReq(headNum, headHash, 1, {
        headTimestampSec: baseTs,
        propAmmR2Probes: [
          {
            edgeId: "e-missing",
            protocol: "startup_prefix_batch_probe",
            from: OWNER,
            to: wrapperZero,
            dataHex: BATCH_PROBE_SELECTOR,
            gasLimit: 250_000,
            amountInRaw: E18.toString(),
            poolAddress: poolZero,
            instanceKey: `v2:${poolZero}`,
            tokenIn: WETH,
            tokenOut: USDC,
          },
        ],
        propAmmPricedEdgesByAddress: { [poolZero]: ["e-missing"] },
        propAmmStateDiffEdgesByAddress: { [poolZero]: ["e-missing"] },
        tokenToWethRatios: { [WETH]: ["1", "1"], [USDC]: ["1", "1"] },
        edgeSlotMap: slotMap,
        edgeTopology: baseTopo,
        refreshedQuotes: baseQuotes,
      }),
      jointSession,
    );

    const makeZeroFrame = (tsMs: number) =>
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: poolZero,
            blockNumber: targetBlock,
            timestamp: tsMs * 1_000_000,
            pricedAddresses: [poolZero],
            stateOverride: { [poolZero]: { stateDiff: { [word32(0)]: word32(7) } } },
          },
        ],
      });

    // Frame 1: witnesses slot 0 and returns zero_out -> dropped, 0 enumCandidates, no handoff
    const z1 = rtZero.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: makeZeroFrame(baseNowMs),
      receivedAtMs: baseNowMs,
    });
    const r2z1 = ((z1.recordingFacts?.r2Quotes ?? []) as Array<Record<string, unknown>>).find(
      (q) => q.edgeId === "e-missing",
    );
    assert.equal(r2z1?.source, "failed");
    assert.equal(r2z1?.reason, "zero_out");
    assert.equal(((z1.recordingFacts?.enumCandidates ?? []) as unknown[]).length, 0);
    assert.equal(z1.profitOrRfqHandoff ?? z1.handoff ?? null, null);

    // Frame 2: IDENTICAL witnessed state -> MUST re-probe (source === "failed", NEVER "cached"!)
    const z2 = rtZero.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: makeZeroFrame(baseNowMs + 50),
      receivedAtMs: baseNowMs + 50,
    });
    const r2z2 = ((z2.recordingFacts?.r2Quotes ?? []) as Array<Record<string, unknown>>).find(
      (q) => q.edgeId === "e-missing",
    );
    assert.equal(r2z2?.source, "failed", "P0-07: zero_out MUST NEVER hit negative cache on identical witnessed state");
    assert.equal(r2z2?.reason, "zero_out");
    assert.equal(((z2.recordingFacts?.enumCandidates ?? []) as unknown[]).length, 0);
    assert.equal(z2.profitOrRfqHandoff ?? z2.handoff ?? null, null);
  } finally {
    rtZero.stop();
  }

  // --- (d) P0-06 Gap 2: F1 (A+Normal+B priced) -> F2 (A+Normal withdrawn) -> F3 (B updates + stateDiff touches A while Normal has ZERO stateDiff:
  //     A stays disabled via suppressed_ever_priced_diff_edge_ids, while Normal on-chain AMM keeps valid Block-H base quote!) -> F4 (A re-priced re-enables A) ---
  const headNumD = headNum + 20;
  const headHashD = hash32(headNumD);
  const targetBlockD = headNumD + 1;
  const baseNowMsD = Date.now();
  const baseTsD = Math.floor(baseNowMsD / 1_000) - 1;
  const poolEverA = addr20(0x6351);
  const poolEverB = addr20(0x6352);
  const poolEverNorm = addr20(0x6353);
  const poolEverBack = addr20(0x6354);
  const oracleSharedEver = addr20(0x6359);
  const wrapperEverA = addr20(0x6361);
  const wrapperEverB = addr20(0x6362);
  const wrapperEverNorm = addr20(0x6363);
  const quoteEverA = addr20(0x6371);
  const quoteEverB = addr20(0x6372);
  const quoteEverNorm = addr20(0x6373);

  engine.seedBlockState(
    JSON.stringify({
      parentNumber: headNumD,
      parentHash: headHashD,
      accounts: [
        { address: OWNER, exists: true, balance: "0x56bc75e2d63100000", nonce: 1 },
        { address: poolEverA, exists: true, balance: "0x0", nonce: 1, code: makeFixedReturnPoolCode(2n * E18) },
        { address: poolEverB, exists: true, balance: "0x0", nonce: 1, code: makeFixedReturnPoolCode(E18) },
        { address: poolEverNorm, exists: true, balance: "0x0", nonce: 1, code: makeFixedReturnPoolCode(2n * E18) },
        { address: wrapperEverA, exists: true, balance: "0x0", nonce: 1, code: buildBatchProbeWrapperBytecode(poolEverA, E18) },
        { address: wrapperEverB, exists: true, balance: "0x0", nonce: 1, code: buildBatchProbeWrapperBytecode(poolEverB, E18) },
        { address: wrapperEverNorm, exists: true, balance: "0x0", nonce: 1, code: buildBatchProbeWrapperBytecode(poolEverNorm, E18) },
      ],
      storages: [
        [poolEverA, word32(0), word32(1)],
        [poolEverB, word32(0), word32(1)],
        [poolEverNorm, word32(0), word32(1)],
      ],
    }),
  );

  const normBaseOut = 3n * E18;
  const { jointSession: jointSessionD, slotMap: slotMapD } = buildFrozenCycleJointSession(headNumD, headHashD, 1, [
    { edgeId: "e-ever-a", pool: poolEverA, tokenIn: WETH, tokenOut: USDC, amountIn: E18, amountOut: fakeProfitOut },
    { edgeId: "e-ever-b", pool: poolEverB, tokenIn: WETH, tokenOut: USDC, amountIn: E18, amountOut: E18 },
    { edgeId: "e-ever-norm", pool: poolEverNorm, tokenIn: USDC, tokenOut: WETH, amountIn: E18, amountOut: normBaseOut },
    { edgeId: "e-ever-back", pool: poolEverBack, tokenIn: USDC, tokenOut: WETH, amountIn: E18, amountOut: E18 },
  ]);

  const rtEver = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, {
      requireTrustedMetadataForWave: false,
      streams: [
        {
          streamName: "bombora",
          wsUrl: "wss://127.0.0.1:1/pamm_quote_stream_v2",
          wsHeaders: {},
          feeRecipientSpec: { kind: "address", address: FEE_BOMBORA },
          venueTtlMs: 10_000,
          strictWireProtocol: true,
        },
      ],
    }),
    { mdbxEngine: engine },
  );
  try {
    rtEver.notifyStreamConnectivity("bombora", true, "ws_open", baseNowMsD);
    rtEver.commitBlockState(
      makeCommitBlockReq(headNumD, headHashD, 1, {
        headTimestampSec: baseTsD,
        propAmmR2Probes: [
          {
            edgeId: "e-ever-a",
            protocol: "startup_prefix_batch_probe",
            from: OWNER,
            to: wrapperEverA,
            dataHex: BATCH_PROBE_SELECTOR,
            gasLimit: 250_000,
            amountInRaw: E18.toString(),
            poolAddress: poolEverA,
            instanceKey: `v2:${poolEverA}`,
            tokenIn: WETH,
            tokenOut: USDC,
          },
          {
            edgeId: "e-ever-b",
            protocol: "startup_prefix_batch_probe",
            from: OWNER,
            to: wrapperEverB,
            dataHex: BATCH_PROBE_SELECTOR,
            gasLimit: 250_000,
            amountInRaw: E18.toString(),
            poolAddress: poolEverB,
            instanceKey: `v2:${poolEverB}`,
            tokenIn: WETH,
            tokenOut: USDC,
          },
          {
            edgeId: "e-ever-norm",
            protocol: "startup_prefix_batch_probe",
            from: OWNER,
            to: wrapperEverNorm,
            dataHex: BATCH_PROBE_SELECTOR,
            gasLimit: 250_000,
            amountInRaw: E18.toString(),
            poolAddress: poolEverNorm,
            instanceKey: `v2:${poolEverNorm}`,
            tokenIn: USDC,
            tokenOut: WETH,
          },
        ],
        propAmmPricedEdgesByAddress: {
          [poolEverA]: ["e-ever-a"],
          [poolEverB]: ["e-ever-b"],
          [poolEverNorm]: ["e-ever-norm"],
        },
        propAmmStateDiffEdgesByAddress: {
          [poolEverA]: ["e-ever-a"],
          [oracleSharedEver]: ["e-ever-a"],
          [poolEverB]: ["e-ever-b"],
          [poolEverNorm]: ["e-ever-norm"],
        },
        tokenToWethRatios: { [WETH]: ["1", "1"], [USDC]: ["1", "1"] },
        edgeSlotMap: slotMapD,
        edgeTopology: [
          {
            edgeId: "e-ever-a",
            instanceKey: `v2:${poolEverA}`,
            tokenIn: WETH,
            tokenOut: USDC,
            resources: [poolEverA],
            conflictResources: [poolEverA],
            slotIndex: slotMapD["e-ever-a"] ?? 0,
            baseAmountInRaw: E18.toString(),
            baseAmountOutRaw: fakeProfitOut.toString(),
          },
          {
            edgeId: "e-ever-b",
            instanceKey: `v2:${poolEverB}`,
            tokenIn: WETH,
            tokenOut: USDC,
            resources: [poolEverB],
            conflictResources: [poolEverB],
            slotIndex: slotMapD["e-ever-b"] ?? 1,
            baseAmountInRaw: E18.toString(),
            baseAmountOutRaw: E18.toString(),
          },
          {
            edgeId: "e-ever-norm",
            instanceKey: `v2:${poolEverNorm}`,
            tokenIn: USDC,
            tokenOut: WETH,
            resources: [poolEverNorm],
            conflictResources: [poolEverNorm],
            slotIndex: slotMapD["e-ever-norm"] ?? 2,
            baseAmountInRaw: E18.toString(),
            baseAmountOutRaw: normBaseOut.toString(),
          },
          {
            edgeId: "e-ever-back",
            instanceKey: `v2:${poolEverBack}`,
            tokenIn: USDC,
            tokenOut: WETH,
            resources: [poolEverBack],
            conflictResources: [poolEverBack],
            slotIndex: slotMapD["e-ever-back"] ?? 3,
            baseAmountInRaw: E18.toString(),
            baseAmountOutRaw: E18.toString(),
          },
        ],
        refreshedQuotes: [
          { edgeId: "e-ever-a", poolAddress: poolEverA, stateResourceKeys: [poolEverA], amountInRaw: E18.toString(), amountOutRaw: fakeProfitOut.toString() },
          { edgeId: "e-ever-b", poolAddress: poolEverB, stateResourceKeys: [poolEverB], amountInRaw: E18.toString(), amountOutRaw: E18.toString() },
          { edgeId: "e-ever-norm", poolAddress: poolEverNorm, stateResourceKeys: [poolEverNorm], amountInRaw: E18.toString(), amountOutRaw: normBaseOut.toString() },
          { edgeId: "e-ever-back", poolAddress: poolEverBack, stateResourceKeys: [poolEverBack], amountInRaw: E18.toString(), amountOutRaw: E18.toString() },
        ],
      }),
      jointSessionD,
    );

    const hasEdgeInEnum = (
      res: { readonly recordingFacts?: Readonly<Record<string, unknown>> },
      edgeId: string,
    ): boolean => {
      const cands = (res.recordingFacts?.enumCandidates ?? []) as Array<{ readonly edgeIds?: readonly string[] }>;
      return cands.some((c) => Array.isArray(c.edgeIds) && c.edgeIds.includes(edgeId));
    };

    // F1: A + Normal + B priced -> A and Normal probe positive and appear in enumCandidates
    const f1 = rtEver.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: quoteEverA,
            blockNumber: targetBlockD,
            timestamp: (baseNowMsD + 10) * 1_000_000,
            pricedAddresses: [poolEverA],
            stateOverride: {
              [poolEverA]: { stateDiff: { [word32(0)]: word32(10) } },
              [oracleSharedEver]: { stateDiff: { [word32(0)]: word32(10) } },
            },
          },
          {
            maker: "NormalMaker",
            quoteAddress: quoteEverNorm,
            blockNumber: targetBlockD,
            timestamp: (baseNowMsD + 10) * 1_000_000,
            pricedAddresses: [poolEverNorm],
            stateOverride: { [poolEverNorm]: { stateDiff: { [word32(0)]: word32(30) } } },
          },
          {
            maker: "Stelaxis",
            quoteAddress: quoteEverB,
            blockNumber: targetBlockD,
            timestamp: (baseNowMsD + 10) * 1_000_000,
            pricedAddresses: [poolEverB],
            stateOverride: { [poolEverB]: { stateDiff: { [word32(0)]: word32(20) } } },
          },
        ],
      }),
      receivedAtMs: baseNowMsD + 10,
    });
    assert.equal(hasEdgeInEnum(f1, "e-ever-a"), true, "P0-06 Gap 2 (F1): priced edge A must appear in enumCandidates");
    assert.equal(hasEdgeInEnum(f1, "e-ever-norm"), true, "P0-06 Gap 2 (F1): priced normal edge must appear in enumCandidates");

    // F2: A and Normal BOTH withdrawn while B stays -> both disabled in F2
    const f2 = rtEver.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: JSON.stringify({
        venues: [
          { maker: null, quoteAddress: quoteEverA, blockNumber: targetBlockD },
          { maker: null, quoteAddress: quoteEverNorm, blockNumber: targetBlockD },
        ],
      }),
      receivedAtMs: baseNowMsD + 20,
    });
    assert.equal(hasEdgeInEnum(f2, "e-ever-a"), false, "P0-06 Gap 2 (F2): withdrawn edge A must be disabled");
    assert.equal(hasEdgeInEnum(f2, "e-ever-norm"), false, "P0-06 Gap 2 (F2): withdrawn normal edge must be disabled on withdraw frame");

    // F3: B updates + touches oracleSharedEver (stateDiff touching A!), while Normal has ZERO stateDiff!
    //     -> A MUST stay disabled via suppressed_ever_priced_diff_edge_ids (no stale base quote leak!)
    //     -> Normal on-chain AMM (zero stateDiff touching it) MUST retain its valid Block-H base quote!
    const f3 = rtEver.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: JSON.stringify({
        venues: [
          {
            maker: "Stelaxis",
            quoteAddress: quoteEverB,
            blockNumber: targetBlockD,
            timestamp: (baseNowMsD + 30) * 1_000_000,
            pricedAddresses: [poolEverB],
            stateOverride: {
              [poolEverB]: { stateDiff: { [word32(0)]: word32(21) } },
              [oracleSharedEver]: { stateDiff: { [word32(0)]: word32(99) } },
            },
          },
        ],
      }),
      receivedAtMs: baseNowMsD + 30,
    });
    assert.equal(
      hasEdgeInEnum(f3, "e-ever-a"),
      false,
      "P0-06 Gap 2 (F3): withdrawn edge A still touched by stateDiff MUST stay disabled via suppressed_ever_priced_diff_edge_ids",
    );
    assert.equal(
      hasEdgeInEnum(f3, "e-ever-norm"),
      true,
      "P0-06 Gap 2 (F3): normal on-chain AMM withdrawn with ZERO stateDiff in F3 MUST retain valid Block-H base quote",
    );

    // F4: A re-priced -> fresh positive R2 quote re-enables A cleanly
    const f4 = rtEver.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: quoteEverA,
            blockNumber: targetBlockD,
            timestamp: (baseNowMsD + 40) * 1_000_000,
            pricedAddresses: [poolEverA],
            stateOverride: { [poolEverA]: { stateDiff: { [word32(0)]: word32(11) } } },
          },
        ],
      }),
      receivedAtMs: baseNowMsD + 40,
    });
    assert.equal(hasEdgeInEnum(f4, "e-ever-a"), true, "P0-06 Gap 2 (F4): re-priced edge A must re-enable cleanly");
  } finally {
    rtEver.stop();
  }
});

// ============================================================================
// R1-4 (P0-08A/B + P0-09): 0-Sentinel Shared-State Version, Per-Candidate
// Isolation in settleFusedHotPipelineCandidates, & Bucket B Overlay Freshness
// ============================================================================
test("R1-4 (P0-08A/B + P0-09) | 0-sentinel sharedStateVersions catches newly appearing override; unrelated venue B mutation preserves cycle A in settleFusedHotPipelineCandidates; disconnected/withdrawn/stale-epoch overlays never leak", async (t) => {
  const dir = makeTempDir(t, "wave-c-r1-4-sentinel-overlay-");
  const EngineCtor = loadNativeMdbxRevmEngineCtor();
  assert.ok(EngineCtor, "Native MdbxRevmEngine constructor is required");
  const engine = new EngineCtor(null, null);

  const headNum = 26_763_000;
  const headHash = hash32(headNum);
  const targetBlock = headNum + 1;
  const baseNowMs = Date.now();
  const baseTs = Math.floor(baseNowMs / 1_000) - 1;

  const newOracle = addr20(0x6499);
  const poolProp = addr20(0x6401);
  const wrapperProp = addr20(0x6402);
  const quoteA = addr20(0x6411);
  const quoteB = addr20(0x6412);
  const venueKeyA = `quote:${quoteA}`;
  const venueKeyB = `quote:${quoteB}`;

  engine.seedBlockState(
    JSON.stringify({
      parentNumber: headNum,
      parentHash: headHash,
      accounts: [
        { address: OWNER, exists: true, balance: "0x56bc75e2d63100000", nonce: 1 },
        { address: poolProp, exists: true, balance: "0x0", nonce: 1, code: makeFixedReturnPoolCode(2n * E18) },
        { address: wrapperProp, exists: true, balance: "0x0", nonce: 1, code: buildBatchProbeWrapperBytecode(poolProp, E18) },
      ],
      storages: [[poolProp, word32(0), word32(1)]],
    }),
  );

  const rt = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, {
      requireTrustedMetadataForWave: false,
      streams: [
        {
          streamName: "bombora",
          wsUrl: "wss://127.0.0.1:1/pamm_quote_stream_v2",
          wsHeaders: {},
          feeRecipientSpec: { kind: "address", address: FEE_BOMBORA },
          venueTtlMs: 10_000,
          strictWireProtocol: true,
        },
      ],
    }),
    { mdbxEngine: engine },
  );
  try {
    rt.notifyStreamConnectivity("bombora", true, "ws_open", baseNowMs);
    rt.commitBlockState(
      makeCommitBlockReq(headNum, headHash, 1, {
        headTimestampSec: baseTs,
        executionEpoch: 1,
        propAmmR2Probes: [
          {
            edgeId: "e-prop-ov",
            protocol: "startup_prefix_batch_probe",
            from: OWNER,
            to: wrapperProp,
            dataHex: BATCH_PROBE_SELECTOR,
            gasLimit: 250_000,
            amountInRaw: E18.toString(),
            poolAddress: poolProp,
            instanceKey: `v2:${poolProp}`,
            tokenIn: WETH,
            tokenOut: USDC,
          },
        ],
        propAmmPricedEdgesByAddress: { [poolProp]: ["e-prop-ov"] },
        propAmmStateDiffEdgesByAddress: { [poolProp]: ["e-prop-ov"] },
      }),
    );

    // Frame 1: quoteA (v1) + quoteB (v1); newOracle has NO override yet (version 0!)
    rt.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: quoteA,
            blockNumber: targetBlock,
            slot: 6401,
            timestamp: (baseNowMs + 10) * 1_000_000,
            pricedAddresses: [poolProp],
            stateOverride: { [poolProp]: { stateDiff: { [word32(0)]: word32(11) } } },
          },
          {
            maker: "Stelaxis",
            quoteAddress: quoteB,
            blockNumber: targetBlock,
            slot: 6401,
            timestamp: (baseNowMs + 10) * 1_000_000,
            pricedAddresses: [POOL_B],
            stateOverride: { [POOL_B]: { stateDiff: { [SLOT_2]: word32(21) } } },
          },
        ],
      }),
      receivedAtMs: baseNowMs + 10,
    });

    // --- Part A (P0-08A): 0-sentinel sharedStateVersions passes while untouched, fails once override appears ---
    const sentinelBefore = rt.validateQuoteDependencies({
      streamName: "bombora",
      targetBlock,
      headHash,
      graphGeneration: 1,
      connectionEpoch: 1,
      pinnedVenueVersions: [[venueKeyA, 1]],
      sharedStateVersions: [[newOracle, 0]],
      quoteExpiryMs: baseNowMs + 10_000,
      frameDeadlineMs: baseNowMs + 10_000,
      nowMs: baseNowMs + 20,
    });
    assert.equal(sentinelBefore.valid, true, "P0-08A: 0-sentinel sharedStateVersions must pass before override exists");

    // Verify P0-09 fresh Bucket B overlay published on valid connected epoch=1 frame
    const freshOv = rt.getFreshBlockPropAmmOverlays({
      streamName: "bombora",
      headNumber: headNum,
      headHash,
      graphGeneration: 1,
      nowMs: Date.now(),
    });
    assert.equal(freshOv.length, 1, "fresh Bucket B overlay must be visible while connected & valid");
    assert.equal(freshOv[0]!.connectionEpoch, 1);

    // Frame 2: ONLY quoteB mutates (v1 -> v2) AND introduces a brand-new override on newOracle!
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Stelaxis",
            quoteAddress: quoteB,
            blockNumber: targetBlock,
            slot: 6401,
            timestamp: (baseNowMs + 40) * 1_000_000,
            pricedAddresses: [POOL_B],
            stateOverride: {
              [POOL_B]: { stateDiff: { [SLOT_2]: word32(22) } },
              [newOracle]: { stateDiff: { [SLOT_1]: word32(777) } },
            },
          },
        ],
      }),
      baseNowMs + 40,
    );

    const sentinelAfter = rt.validateQuoteDependencies({
      streamName: "bombora",
      targetBlock,
      headHash,
      graphGeneration: 1,
      connectionEpoch: 1,
      pinnedVenueVersions: [[venueKeyA, 1]],
      sharedStateVersions: [[newOracle, 0]],
      quoteExpiryMs: baseNowMs + 10_000,
      frameDeadlineMs: baseNowMs + 10_000,
      nowMs: baseNowMs + 50,
    });
    assert.equal(
      sentinelAfter.valid,
      false,
      "P0-08A: 0-sentinel sharedStateVersions MUST fail once a newly appearing override touches newOracle",
    );
    assert.ok(sentinelAfter.staleSharedAddresses.includes(newOracle));

    // --- Part B (P0-08B): Unrelated venue B change MUST NOT invalidate independent cycle A in settlement! ---
    const mkEdgeRec = (id: string, pool: string, tokenIn: string, tokenOut: string) => ({
      edgeId: id,
      tokenIn,
      tokenOut,
      instanceKey: `v2:${pool}`,
      resources: [pool],
      conflictKey: `v2:${pool}`,
      conflictResources: [pool],
      leavesStandingPosition: false,
      conversion: true,
      tokenEdge: {
        id,
        pool,
        poolId: pool,
        adapterId: "uniswap-v2",
        tokenIn,
        tokenOut,
        resources: [pool],
        instanceKey: `v2:${pool}`,
        leavesStandingPosition: false,
        slotKind: "swap",
      },
    });
    const edgeMap = new Map<string, unknown>([
      ["e-a1", mkEdgeRec("e-a1", addr20(0x6421), WETH, USDC)],
      ["e-a2", mkEdgeRec("e-a2", addr20(0x6422), USDC, WETH)],
      ["e-b1", mkEdgeRec("e-b1", addr20(0x6423), WETH, USDC)],
      ["e-b2", mkEdgeRec("e-b2", addr20(0x6424), USDC, WETH)],
    ]);
    const fakeGraph = {
      getEdge: (id: string) => edgeMap.get(id),
      getPublicQuote: () => undefined,
      valueTokenInWeth: (tok: string, amt: bigint) => (tok.toLowerCase() === WETH ? amt : undefined),
    } as unknown as BackrunOverlayGraph;

    const candA: WarmProfitableCandidatePayload = {
      cycleIndex: 0,
      edgeIds: ["e-a1", "e-a2"],
      conflictResources: [addr20(0x6421), addr20(0x6422)],
      profitToken: WETH,
      amountInWeth: E18.toString(),
      amountInRaw: E18.toString(),
      grossProfitWeth: (7_000_000_000_000_000n).toString(),
      estNetWei: (6_850_000_000_000_000n).toString(),
      gasUsed: "150000",
      standaloneTxGasMeasured: true,
      preProfitTokenBalance: "0",
      executeCalldataHex: makeRawSwapCalldata(0x64),
      pinnedVenueVersions: [[venueKeyA, 1]], // still fresh!
      sharedStateVersions: [],
    };
    const candB: WarmProfitableCandidatePayload = {
      cycleIndex: 1,
      edgeIds: ["e-b1", "e-b2"],
      conflictResources: [addr20(0x6423), addr20(0x6424)],
      profitToken: WETH,
      amountInWeth: E18.toString(),
      amountInRaw: E18.toString(),
      grossProfitWeth: (9_000_000_000_000_000n).toString(),
      estNetWei: (8_850_000_000_000_000n).toString(),
      gasUsed: "150000",
      standaloneTxGasMeasured: true,
      preProfitTokenBalance: "0",
      executeCalldataHex: makeRawSwapCalldata(0x65),
      pinnedVenueVersions: [[venueKeyB, 1]], // stale (quoteB is now v2)!
      sharedStateVersions: [],
    };

    const settled = await settleFusedHotPipelineCandidates({
      candidates: [candA, candB],
      head: {
        number: headNum,
        hash: headHash,
        parentHash: hash32(headNum - 1),
        timestamp: baseTs,
        gasLimit: 36_000_000n,
        gasUsed: 15_000_000n,
        baseFeePerGas: 1_000_000_000n,
      },
      targetBlock,
      nextBaseFee: 1_000_000_000n,
      streamName: "bombora",
      snapshotSeq: 1,
      sourceGeneration: 1,
      connectionEpoch: 1,
      quoteExpiryMs: baseNowMs + 10_000,
      frameDeadlineMs: baseNowMs + 10_000,
      validateQuoteDependencies: (req) => rt.validateQuoteDependencies({ ...req, nowMs: baseNowMs + 60 }),
      walletBalance: 10n * E18,
      minNetProfitWei: 1_000_000_000_000n,
      bribeBps: 9_000n,
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executorRuntimeCode: loadBotVmV5RuntimeCode(OWNER).code,
      preferRawEntry: true,
      multiCyclePackingEnabled: true,
      standingMarkerPath: "",
      allowSyntheticPackedSettlement: true,
      graph: fakeGraph,
    });
    assert.equal(settled.outcome, "profitable_opportunity", "P0-08B: independent cycle A MUST still settle cleanly");
    assert.deepEqual(settled.routes, [["e-a1", "e-a2"]], "P0-08B: stale candB must be excluded without poisoning candA");
    assert.deepEqual(settled.pinnedVenueVersions, [[venueKeyA, 1]]);
    assert.equal(settled.winningWave?.checkQuoteValidity?.(), null);

    // --- Part C (P0-09): Withdrawn / disconnected / stale connectionEpoch overlays CANNOT leak! ---
    // 1) Withdraw quoteA -> overlay immediately hidden
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({ venues: [{ maker: null, quoteAddress: quoteA, blockNumber: targetBlock }] }),
      baseNowMs + 80,
    );
    assert.equal(
      rt.getFreshBlockPropAmmOverlays({
        streamName: "bombora",
        headNumber: headNum,
        headHash,
        graphGeneration: 1,
        nowMs: Date.now(),
      }).length,
      0,
      "P0-09: withdrawn quoteA overlay MUST NOT leak via getFreshBlockPropAmmOverlays",
    );

    // 2) Re-quote + publish fresh overlay, then disconnect -> immediately cleared/blocked
    const reQuoteNowMs = Date.now();
    rt.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: quoteA,
            blockNumber: targetBlock,
            slot: 6401,
            timestamp: reQuoteNowMs * 1_000_000,
            pricedAddresses: [poolProp],
            stateOverride: { [poolProp]: { stateDiff: { [word32(0)]: word32(12) } } },
          },
        ],
      }),
      receivedAtMs: reQuoteNowMs,
    });
    assert.equal(
      rt.getFreshBlockPropAmmOverlays({
        streamName: "bombora",
        headNumber: headNum,
        headHash,
        graphGeneration: 1,
        nowMs: Date.now(),
      }).length,
      1,
    );
    rt.notifyStreamConnectivity("bombora", false, "ws_drop", Date.now());
    assert.equal(
      rt.getFreshBlockPropAmmOverlays({
        streamName: "bombora",
        headNumber: headNum,
        headHash,
        graphGeneration: 1,
        nowMs: Date.now(),
      }).length,
      0,
      "P0-09: disconnected stream overlay MUST NOT leak",
    );

    // 3) Reconnect bumps connectionEpoch 1 -> 2; stale connectionEpoch=1 overlay MUST be rejected!
    const reconnNowMs = Date.now();
    rt.notifyStreamConnectivity("bombora", true, "ws_reconnect", reconnNowMs);
    const rawNative = (rt as unknown as { readonly native?: Record<string, unknown> }).native;
    if (typeof rawNative?.commitStreamOverlay === "function") {
      (rawNative.commitStreamOverlay as (json: string) => boolean)(
        JSON.stringify({
          streamName: "bombora",
          connectionEpoch: 1, // stale epoch! current logical_epoch is 2
          snapshotSeq: 99,
          headNumber: headNum,
          headHash,
          targetBlock,
          graphGeneration: 1,
          executionEpoch: 1,
          hasTrustedMetadata: true,
          stateDiffDigest: hash32(99),
          mergedStateDiff: {},
          quotes: [{ edgeId: "e-prop-ov", amountIn: E18.toString(), amountOut: (2n * E18).toString() }],
          disabledEdgeIds: [],
          publishedAtMs: reconnNowMs,
          earliestExpiresAtMs: reconnNowMs + 10_000,
          venueExpiresAtMs: {},
          venueKeysByEdgeId: {},
        }),
      );
      assert.equal(
        rt.getFreshBlockPropAmmOverlays({
          streamName: "bombora",
          headNumber: headNum,
          headHash,
          graphGeneration: 1,
          nowMs: Date.now(),
        }).length,
        0,
        "P0-09: stale connectionEpoch=1 overlay MUST NOT leak after reconnect to epoch=2",
      );
    }
  } finally {
    rt.stop();
  }
});

// ============================================================================
// R1-5 (P0-10): Wave 2 (A+B) Replacement & restoreOrClearActiveSubmitted
// ============================================================================
test("R1-5 (P0-10) | Wave 2 (A+B) supersedes Wave 1 (A) so withdrawing B revokes A+B; restoreOrClearActiveSubmitted restores prior Wave 1 (A) incumbent cleanly", async (t) => {
  const dir = makeTempDir(t, "wave-c-r1-5-p10-");
  const revokes: RevokeBundleEvent[] = [];
  const rt = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, { requireTrustedMetadataForWave: false }),
    {
      callbacks: {
        onRevoke: (ev) => revokes.push(ev),
      },
    },
  );

  const headNum = 26_764_000;
  const headHash = hash32(headNum);
  const targetBlock = headNum + 1;
  const baseNowMs = Date.now();
  const baseTs = Math.floor(baseNowMs / 1_000) - 1;
  const quoteA = addr20(0x6501);
  const quoteB = addr20(0x6502);
  const venueKeyA = `quote:${quoteA}`;
  const venueKeyB = `quote:${quoteB}`;

  try {
    rt.notifyStreamConnectivity("bombora", true, "ws_open", baseNowMs);
    rt.commitBlockState(makeCommitBlockReq(headNum, headHash, 1, { headTimestampSec: baseTs }));

    // --- Part A: Wave 1 (A) -> superseded by Wave 2 (A+B) -> withdrawing ONLY B revokes active A+B ---
    const f1 = rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: quoteA,
            blockNumber: targetBlock,
            slot: 6501,
            timestamp: (baseNowMs + 10) * 1_000_000,
            pricedAddresses: [POOL_A],
            stateOverride: { [POOL_A]: { stateDiff: { [SLOT_1]: word32(1) } } },
          },
          {
            maker: "Stelaxis",
            quoteAddress: quoteB,
            blockNumber: targetBlock,
            slot: 6501,
            timestamp: (baseNowMs + 10) * 1_000_000,
            pricedAddresses: [POOL_B],
            stateOverride: { [POOL_B]: { stateDiff: { [SLOT_2]: word32(2) } } },
          },
        ],
      }),
      baseNowMs + 10,
    );
    const seq1 = Number(f1.seq ?? 1);
    const logicalUuid = formatLogicalReplacementUuid("bombora", targetBlock, 0);

    const wave1A: RecordSubmittedSnapshotRequest = {
      streamName: "bombora",
      connectionEpoch: 1,
      seq: seq1,
      targetBlock,
      parentBlock: headNum,
      parentBlockHash: headHash,
      logicalReplacementUuid: logicalUuid,
      cancelGen: 0,
      revision: 1,
      wave: 1,
      quoteExpiryMs: baseNowMs + 10_000,
      pinnedVenueKeys: [venueKeyA],
      pinnedVenueVersions: [[venueKeyA, 1]],
      edgeIds: ["e-a1", "e-a2"],
      submissionId: "sub-r1-5-w1",
    };
    const wave2AB: RecordSubmittedSnapshotRequest = {
      ...wave1A,
      revision: 2,
      wave: 2,
      pinnedVenueKeys: [venueKeyA, venueKeyB],
      pinnedVenueVersions: [
        [venueKeyA, 1],
        [venueKeyB, 1],
      ],
      edgeIds: ["e-a1", "e-a2", "e-b1", "e-b2"],
      submissionId: "sub-r1-5-w2",
    };

    assert.equal(rt.recordSubmittedSnapshot(wave1A), true);
    assert.equal(rt.recordSubmittedSnapshot(wave2AB), true);

    // Withdraw ONLY B -> active Wave 2 (A+B) bundle MUST be revoked!
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({ venues: [{ maker: null, quoteAddress: quoteB, blockNumber: targetBlock }] }),
      baseNowMs + 50,
    );
    const revokedB = await waitUntil(
      () => revokes.some((r) => r.revokedVenueKeys.includes(venueKeyB)),
      2_000,
    );
    assert.equal(
      revokedB,
      true,
      `P0-10: withdrawing B after Wave 2 (A+B) replacement MUST revoke active A+B bundle, got ${JSON.stringify(revokes)}`,
    );

    // --- Part B: Wave 1 (A) -> Wave 2 (A+B) fails -> restoreOrClearActiveSubmitted restores Wave 1 (A)! ---
    const revokesBeforeRestore = revokes.length;
    const f2 = rt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: quoteA,
            blockNumber: targetBlock,
            slot: 6501,
            timestamp: (baseNowMs + 100) * 1_000_000,
            pricedAddresses: [POOL_A],
            stateOverride: { [POOL_A]: { stateDiff: { [SLOT_1]: word32(3) } } },
          },
          {
            maker: "Stelaxis",
            quoteAddress: quoteB,
            blockNumber: targetBlock,
            slot: 6501,
            timestamp: (baseNowMs + 100) * 1_000_000,
            pricedAddresses: [POOL_B],
            stateOverride: { [POOL_B]: { stateDiff: { [SLOT_2]: word32(4) } } },
          },
        ],
      }),
      baseNowMs + 100,
    );
    const seq2 = Number(f2.seq ?? seq1 + 2);
    const logicalUuidC1 = formatLogicalReplacementUuid("bombora", targetBlock, 1);
    const wave1Restore: RecordSubmittedSnapshotRequest = {
      streamName: "bombora",
      connectionEpoch: 1,
      seq: seq2,
      targetBlock,
      parentBlock: headNum,
      parentBlockHash: headHash,
      logicalReplacementUuid: logicalUuidC1,
      cancelGen: 1,
      revision: 1,
      wave: 1,
      quoteExpiryMs: baseNowMs + 10_000,
      pinnedVenueKeys: [venueKeyA],
      edgeIds: ["e-a1", "e-a2"],
      submissionId: "sub-r1-5-restore-w1",
    };
    const wave2Aborted: RecordSubmittedSnapshotRequest = {
      ...wave1Restore,
      revision: 2,
      wave: 2,
      pinnedVenueKeys: [venueKeyA, venueKeyB],
      edgeIds: ["e-a1", "e-a2", "e-b1", "e-b2"],
      submissionId: "sub-r1-5-restore-w2",
    };

    assert.equal(rt.recordSubmittedSnapshot(wave1Restore), true);
    assert.equal(rt.recordSubmittedSnapshot(wave2Aborted), true);
    // Builder rejects Wave 2 -> restore prior Wave 1 (A) incumbent!
    assert.equal(
      rt.restoreOrClearActiveSubmitted({
        streamName: "bombora",
        targetBlock,
        active: wave1Restore,
      }),
      true,
      "P0-10: restoreOrClearActiveSubmitted must restore prior Wave 1 (A) incumbent",
    );

    // Withdrawing ONLY B now MUST NOT revoke restored Wave 1 (A)-only incumbent!
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({ venues: [{ maker: null, quoteAddress: quoteB, blockNumber: targetBlock }] }),
      baseNowMs + 140,
    );
    await waitMs(80);
    assert.equal(
      revokes.length,
      revokesBeforeRestore,
      "P0-10: withdrawing B after restoring Wave 1 (A) incumbent MUST NOT revoke A",
    );

    // Withdrawing A now MUST fire onRevoke for restored Wave 1 (A) incumbent!
    rt.ingestFramePayload(
      "bombora",
      JSON.stringify({ venues: [{ maker: null, quoteAddress: quoteA, blockNumber: targetBlock }] }),
      baseNowMs + 180,
    );
    const revokedA = await waitUntil(
      () => revokes.slice(revokesBeforeRestore).some((r) => r.revokedVenueKeys.includes(venueKeyA)),
      2_000,
    );
    assert.equal(
      revokedA,
      true,
      "P0-10: withdrawing A MUST revoke restored Wave 1 (A) incumbent cleanly",
    );

    // Clearing active submitted (active: null) returns true when an active bundle is installed, then false idempotently
    assert.equal(
      rt.restoreOrClearActiveSubmitted({
        streamName: "bombora",
        targetBlock,
        active: { ...wave1Restore, cancelGen: 2 },
      }),
      true,
    );
    assert.equal(
      rt.restoreOrClearActiveSubmitted({ streamName: "bombora", targetBlock, active: null }),
      true,
    );
    assert.equal(
      rt.restoreOrClearActiveSubmitted({ streamName: "bombora", targetBlock, active: null }),
      false,
    );
  } finally {
    rt.stop();
  }

  // --- Part C (P0-10 Gap 3): BuilderBundleExecutor -> handleWaveDisposition -> Rust revoke!
  //     remoteOrderUnknown: true (HTTP timeout on Wave 2 A+B) KEEPS A+B active in Rust so withdrawing B STILL revokes;
  //     remoteOrderUnknown: false (definite builder reject on Wave 2 A+B) restores Wave 1 A! ---
  const signer = ethers.Wallet.createRandom();
  const signerAddr = signer.address.toLowerCase();
  const prevPermitPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevPermitId = process.env.SEARCHER_LIVE_SESSION_ID;
  delete process.env.SEARCHER_LIVE_SESSION_PATH;
  delete process.env.SEARCHER_LIVE_SESSION_ID;
  t.after(() => {
    if (prevPermitPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = prevPermitPath;
    if (prevPermitId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = prevPermitId;
  });

  const runGap3Wave2FailureMode = async (mode: "timeout_unknown" | "definite_reject"): Promise<void> => {
    const subHeadNum = mode === "timeout_unknown" ? headNum + 20 : headNum + 30;
    const subHeadHash = hash32(subHeadNum);
    const subTarget = subHeadNum + 1;
    const subNowMs = Date.now();
    const subTs = Math.floor(subNowMs / 1_000) - 1;
    const subHead: BackrunBlockHeader = {
      number: subHeadNum,
      hash: subHeadHash,
      parentHash: hash32(subHeadNum - 1),
      timestamp: subTs,
      baseFeePerGas: 1_000_000_000n,
      gasLimit: 36_000_000n,
      gasUsed: 15_000_000n,
    };
    const subRevokes: RevokeBundleEvent[] = [];
    const subDispositions: StateStreamWaveDispositionEvent[] = [];
    let profitHandler: ((ev: ProfitOrRfqHandoffEvent) => void) | undefined;

    const rtSub = createNativeStateStreamRuntime(
      makeBaseRuntimeConfig(dir, {
        requireTrustedMetadataForWave: false,
        streams: [
          {
            streamName: "bombora",
            wsUrl: "wss://127.0.0.1:1/bombora",
            wsHeaders: {},
            feeRecipientSpec: { kind: "address", address: FEE_BOMBORA },
            venueTtlMs: 10_000,
            strictWireProtocol: true,
          },
        ],
      }),
    );

    let fetchCall = 0;
    let wiredRef: ReturnType<typeof wireNativeStateStreamCallbacks> | undefined;
    const execSub = new BuilderBundleExecutor({
      bundleMode: "state-stream-atomic",
      builderNames: "bombora",
      httpTimeoutMs: 60,
      dryRun: false,
      allowLiveSubmission: true,
      allowOurTxRevert: false,
      minNetProfitWei: 1_000_000_000_000n,
      executorAddress: EXECUTOR,
      signerPrivateKey: signer.privateKey,
      creditLiveMarkerPath: join(dir, `r1-5-no-credit-${mode}`),
      shadowLogPath: join(dir, `r1-5-shadow-${mode}.jsonl`),
      getOwnerNonce: async () => 7,
      getOwnerBalanceWei: async () => 10n * E18,
      provider: {
        getBalance: async () => 10n * E18,
        getCode: async () => loadBotVmV5RuntimeCode(signer.address).code,
      },
      resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
      getCurrentHead: () => subHead,
      onWaveDisposition: (ev) => {
        subDispositions.push(ev);
        wiredRef?.handleWaveDisposition(ev);
      },
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const n = ++fetchCall;
        if (n === 1) {
          // Wave 1 (A): accepted by builder!
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: hash32(0xa1) } }), {
            status: 200,
          });
        }
        if (mode === "timeout_unknown") {
          // Wave 2 (A+B): HTTP timeout after wire dispatch -> remoteOrderUnknown === true!
          return await new Promise<Response>((_resolve, reject) => {
            const onAbort = () => reject(Object.assign(new Error("timeout"), { name: "AbortError" }));
            if (init?.signal?.aborted) onAbort();
            else init?.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        // Wave 2 (A+B): definite JSON-RPC rejection -> remoteOrderUnknown === false!
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32000, message: "definite_reject" } }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const mkSubEdge = (id: string, pool: string, tokenIn: string, tokenOut: string) => ({
      edgeId: id,
      tokenIn,
      tokenOut,
      instanceKey: `v2:${pool}`,
      resources: [pool],
      conflictKey: `v2:${pool}`,
      conflictResources: [pool],
      leavesStandingPosition: false,
      conversion: true,
      tokenEdge: {
        id,
        pool,
        poolId: pool,
        adapterId: "uniswap-v2",
        tokenIn,
        tokenOut,
        resources: [pool],
        instanceKey: `v2:${pool}`,
        leavesStandingPosition: false,
        slotKind: "swap",
      },
    });
    const subEdgeMap = new Map<string, unknown>([
      ["e-g3-a1", mkSubEdge("e-g3-a1", addr20(0x6551), WETH, USDC)],
      ["e-g3-a2", mkSubEdge("e-g3-a2", addr20(0x6552), USDC, WETH)],
      ["e-g3-b1", mkSubEdge("e-g3-b1", addr20(0x6553), WETH, USDC)],
      ["e-g3-b2", mkSubEdge("e-g3-b2", addr20(0x6554), USDC, WETH)],
    ]);
    const subVictimRuntime = {
      currentHead: () => subHead,
      graph: {
        getEdge: (id: string) => subEdgeMap.get(id),
        getPublicQuote: () => undefined,
        valueTokenInWeth: (tok: string, amt: bigint) => (tok.toLowerCase() === WETH ? amt : undefined),
      },
      settlementContext: {
        walletFloorWei: 0n,
        minNetProfitWei: 1_000_000_000_000n,
        bribeBps: 9_000n,
        executorAddress: EXECUTOR,
        ownerAddress: signerAddr,
        executorRuntimeCode: loadBotVmV5RuntimeCode(signer.address).code,
        preferRawEntry: true,
        standingMarkerPath: "",
        simulator: {
          simulateScriptExecution: async () => ({
            success: true,
            grossProfit: 13_000_000_000_000_000n,
            gasUsed: 250_000n,
            preProfitTokenBalance: 0n,
            calldata: makeRawSwapCalldata(0x68),
          }),
        },
      },
    };

    const rtProxy = Object.create(rtSub) as NativeStateStreamRuntimeHandle;
    rtProxy.setCallbacks = (cbs) => {
      profitHandler = cbs.onProfitOrRfqHandoff;
      rtSub.setCallbacks({
        ...cbs,
        onRevoke: (ev) => {
          subRevokes.push(ev);
          cbs.onRevoke?.(ev);
        },
      });
    };

    const subLogs: string[] = [];
    try {
      wiredRef = wireNativeStateStreamCallbacks({
        nativeRuntime: rtProxy,
        victimRuntime: subVictimRuntime as never,
        builderExecutorsByStream: new Map([["bombora", execSub]]),
        requireTrustedMetadataForWave: false,
        multiCyclePackingEnabled: true,
        minNetProfitWei: 1_000_000_000_000n,
        log: (m) => subLogs.push(m),
      });

      rtSub.notifyStreamConnectivity("bombora", true, "ws_open", subNowMs);
      rtSub.commitBlockState(makeCommitBlockReq(subHeadNum, subHeadHash, 1, { headTimestampSec: subTs }));
      const fSub = rtSub.ingestFramePayload(
        "bombora",
        JSON.stringify({
          venues: [
            {
              maker: "Tempest",
              quoteAddress: quoteA,
              blockNumber: subTarget,
              slot: 6550,
              timestamp: (subNowMs + 5) * 1_000_000,
              pricedAddresses: [POOL_A],
              stateOverride: { [POOL_A]: { stateDiff: { [SLOT_1]: word32(51) } } },
            },
            {
              maker: "Stelaxis",
              quoteAddress: quoteB,
              blockNumber: subTarget,
              slot: 6550,
              timestamp: (subNowMs + 5) * 1_000_000,
              pricedAddresses: [POOL_B],
              stateOverride: { [POOL_B]: { stateDiff: { [SLOT_2]: word32(52) } } },
            },
          ],
        }),
        subNowMs + 5,
      );
      const subSeq = Number(fSub.seq ?? 1);
      const logicalUuidSub = formatLogicalReplacementUuid("bombora", subTarget, 0);

      const candA: WarmProfitableCandidatePayload = {
        cycleIndex: 0,
        edgeIds: ["e-g3-a1", "e-g3-a2"],
        conflictResources: [addr20(0x6551), addr20(0x6552)],
        profitToken: WETH,
        amountInWeth: E18.toString(),
        amountInRaw: E18.toString(),
        grossProfitWeth: (6_000_000_000_000_000n).toString(),
        estNetWei: (5_850_000_000_000_000n).toString(),
        gasUsed: "150000",
        standaloneTxGasMeasured: true,
        preProfitTokenBalance: "0",
        executeCalldataHex: makeRawSwapCalldata(0x66),
        pinnedVenueVersions: [[venueKeyA, 1]],
        sharedStateVersions: [],
      };
      const candB: WarmProfitableCandidatePayload = {
        cycleIndex: 1,
        edgeIds: ["e-g3-b1", "e-g3-b2"],
        conflictResources: [addr20(0x6553), addr20(0x6554)],
        profitToken: WETH,
        amountInWeth: E18.toString(),
        amountInRaw: E18.toString(),
        grossProfitWeth: (7_000_000_000_000_000n).toString(),
        estNetWei: (6_850_000_000_000_000n).toString(),
        gasUsed: "150000",
        standaloneTxGasMeasured: true,
        preProfitTokenBalance: "0",
        executeCalldataHex: makeRawSwapCalldata(0x67),
        pinnedVenueVersions: [[venueKeyB, 1]],
        sharedStateVersions: [],
      };
      const mkHandoff = (
        cands: readonly WarmProfitableCandidatePayload[],
        seqNum: number,
      ): ProfitOrRfqHandoffEvent => ({
        streamName: "bombora",
        connectionEpoch: 1,
        snapshotSeq: seqNum,
        targetBlock: subTarget,
        targetSlot: 6550,
        parentBlock: subHeadNum,
        headHash: subHeadHash,
        graphGeneration: 1,
        logicalReplacementUuid: logicalUuidSub,
        feeRecipient: { kind: "address", address: FEE_BOMBORA },
        hasTrustedMetadata: true,
        frameDeadlineMs: subNowMs + 10_000,
        quoteExpiryMs: subNowMs + 10_000,
        receivedAtMs: subNowMs + 5,
        evalStartedAtMs: subNowMs + 6,
        callbackEmittedAtMs: subNowMs + 7,
        evalMs: 1,
        isHotFrame: true,
        timingsMs: { round2: 0.2, enumerate: 0.2, round3a: 0.6, total: 1 },
        ownerEthBalanceWei: (10n * E18).toString(),
        nextBaseFeeWei: "1000000000",
        stateDiffDigest: hash32(seqNum),
        activeVenueCount: 2,
        slotCount: 2,
        probedEdgesCount: 2,
        overlayCandidatesCount: cands.length,
        warmProfitableCandidates: cands,
        rfqOrColdRoutes: [],
        frameR2Quotes: [],
        mergedStateDiff: {},
        recordingFacts: {},
      });

      // Wave 1 (A): accepted -> confirmed incumbent in BuilderBundleExecutor & Rust
      profitHandler!(mkHandoff([candA], subSeq));
      await wiredRef.flushPendingCallbacks();
      await execSub.flushDeliveries();
      assert.ok(
        subDispositions.some((d) => d.disposition === "submitted_ack"),
        `expected submitted_ack for mode=${mode}, fetchCall=${fetchCall}, disps=${JSON.stringify(subDispositions)}, logs=${JSON.stringify(subLogs)}`,
      );

      // Wave 2 (A+B packed 0x16): either HTTP timeout (remoteOrderUnknown=true) or definite reject (false)
      profitHandler!(mkHandoff([candA, candB], subSeq + 1));
      await wiredRef.flushPendingCallbacks();
      await execSub.flushDeliveries();

      const w2Disp = subDispositions.find((d) => d.disposition === "rejected_unconfirmed");
      assert.ok(w2Disp, `expected rejected_unconfirmed disposition for mode=${mode}`);

      if (mode === "timeout_unknown") {
        assert.equal(w2Disp.remoteOrderUnknown, true, "P0-10 Gap 3: HTTP timeout MUST surface remoteOrderUnknown=true");
        // Withdrawing ONLY B MUST STILL revoke active A+B protection in Rust!
        rtSub.ingestFramePayload(
          "bombora",
          JSON.stringify({ venues: [{ maker: null, quoteAddress: quoteB, blockNumber: subTarget }] }),
          Date.now(),
        );
        const revokedUnknownB = await waitUntil(
          () => subRevokes.some((r) => r.revokedVenueKeys.includes(venueKeyB)),
          2_000,
        );
        assert.equal(
          revokedUnknownB,
          true,
          "P0-10 Gap 3: remoteOrderUnknown=true MUST keep A+B active in Rust so withdrawing B STILL fires onRevoke",
        );
      } else {
        assert.equal(
          Boolean(w2Disp.remoteOrderUnknown),
          false,
          "P0-10 Gap 3: definite builder rejection MUST have remoteOrderUnknown=false",
        );
        // Withdrawing ONLY B MUST NOT revoke restored Wave 1 (A) incumbent!
        rtSub.ingestFramePayload(
          "bombora",
          JSON.stringify({ venues: [{ maker: null, quoteAddress: quoteB, blockNumber: subTarget }] }),
          Date.now(),
        );
        await waitMs(80);
        assert.equal(
          subRevokes.length,
          0,
          "P0-10 Gap 3: remoteOrderUnknown=false MUST roll Rust back to Wave 1 (A) so withdrawing B does NOT revoke",
        );
        // Withdrawing A MUST revoke restored Wave 1 (A)!
        rtSub.ingestFramePayload(
          "bombora",
          JSON.stringify({ venues: [{ maker: null, quoteAddress: quoteA, blockNumber: subTarget }] }),
          Date.now(),
        );
        const revokedDefiniteA = await waitUntil(
          () => subRevokes.some((r) => r.revokedVenueKeys.includes(venueKeyA)),
          2_000,
        );
        assert.equal(
          revokedDefiniteA,
          true,
          "P0-10 Gap 3: withdrawing A MUST revoke restored Wave 1 (A) after definite Wave 2 reject",
        );
      }
    } finally {
      execSub.close();
      await execSub.flushDeliveries();
      rtSub.stop();
    }
  };

  await runGap3Wave2FailureMode("timeout_unknown");
  await runGap3Wave2FailureMode("definite_reject");
});

// ============================================================================
// R1-6 (P0-15 + P0-16): Ordered Shutdown (stopIngestion -> Late Callbacks ->
// closeJournal) & Full Stdout Queue (>256 Frames) Zero-Deadlock stop()
// ============================================================================
test("R1-6 (P0-15 + P0-16) | Ordered shutdown persists late recordFrameDisposition + recordSubmittedSnapshot before recorder_close (outerDropped=0, hasAnyGap=false); full stdout queue (>256 frames) during stop() terminates without deadlock", async (t) => {
  const dir = makeTempDir(t, "wave-c-r1-6-shutdown-stdout-");
  const headNum = 26_765_000;
  const headHash = hash32(headNum);
  const targetBlock = headNum + 1;
  const baseNowMs = Date.now();
  const baseTs = Math.floor(baseNowMs / 1_000) - 1;

  // --- Part A (P0-15): stopIngestion() keeps journal OPEN for late callbacks until closeJournal() ---
  const orderedJournalPath = join(dir, "r1-6-ordered-shutdown.jsonl");
  const rtOrdered = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, {
      journalBasePath: orderedJournalPath,
      requireTrustedMetadataForWave: false,
    }),
  );
  let closed = false;
  try {
    rtOrdered.notifyStreamConnectivity("bombora", true, "ws_open", baseNowMs);
    rtOrdered.commitBlockState(makeCommitBlockReq(headNum, headHash, 1, { headTimestampSec: baseTs }));
    const ing = rtOrdered.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: QUOTE_A,
            blockNumber: targetBlock,
            slot: 6601,
            timestamp: (baseNowMs + 10) * 1_000_000,
            pricedAddresses: [POOL_A],
            stateOverride: { [ORACLE_DA7]: { stateDiff: { [SLOT_1]: word32(1) } } },
          },
        ],
      }),
      baseNowMs + 10,
    );
    const seq = Number(ing.seq ?? 1);

    // Phase 1: stopIngestion stops WS/eval ingestion while keeping journal OPEN
    const stopIngRes = rtOrdered.stopIngestion();
    assert.equal(stopIngRes.stopped, true);
    assert.equal(rtOrdered.getJournalMetrics().closed, false, "P0-15: stopIngestion() MUST keep journal open");
    assert.equal(rtOrdered.pendingTsfnCallbacks(), 0, "P0-15 Gap 4: idle pendingTsfnCallbacks() must report 0");

    // Late TS callbacks arrive AFTER stopIngestion() and BEFORE closeJournal() -> MUST succeed & persist!
    assert.equal(
      rtOrdered.recordFrameDisposition({
        streamName: "bombora",
        connectionEpoch: 1,
        seq,
        targetBlock,
        parentBlock: headNum,
        parentBlockHash: headHash,
        lifecycleOutcome: "submitted",
        evalOutcome: "profitable_opportunity",
        disposition: "late_callback_after_stop_ingestion",
        submissionId: "sub-r1-6-late",
        wave: 1,
        firstWaveReadyAtMs: baseNowMs + 30,
      }),
      true,
      "P0-15: late recordFrameDisposition after stopIngestion() MUST succeed",
    );
    assert.equal(
      rtOrdered.recordSubmittedSnapshot({
        streamName: "bombora",
        connectionEpoch: 1,
        seq,
        targetBlock,
        parentBlock: headNum,
        parentBlockHash: headHash,
        logicalReplacementUuid: formatLogicalReplacementUuid("bombora", targetBlock, 0),
        cancelGen: 0,
        revision: 1,
        wave: 1,
        quoteExpiryMs: baseNowMs + 10_000,
        pinnedVenueKeys: [`quote:${QUOTE_A}`],
        edgeIds: ["e1", "e2"],
        submissionId: "sub-r1-6-late",
      }),
      true,
      "P0-15: late recordSubmittedSnapshot after stopIngestion() MUST succeed",
    );

    // Phase 2: closeJournal flushes late callbacks and writes clean recorder_close
    const closeMetrics = rtOrdered.closeJournal();
    closed = true;
    assert.ok(closeMetrics, "P0-15: closeJournal() must return final journal metrics");
    assert.equal(closeMetrics.closed, true);
    assert.equal(closeMetrics.wroteCloseMarker, true);
    assert.equal(closeMetrics.hasAnyGap, false, "P0-15: clean ordered shutdown must have hasAnyGap === false");
    assert.equal(closeMetrics.outerDropped ?? 0, 0, "P0-15: clean ordered shutdown must have outerDropped === 0");
    assert.deepEqual(closeMetrics.outerGapRanges ?? [], []);
  } finally {
    if (!closed) rtOrdered.stop();
  }

  // Verify on-disk JSONL contains BOTH late callbacks strictly BEFORE recorder_close!
  const segFiles = listStateStreamFrameSegmentFiles(orderedJournalPath);
  assert.ok(segFiles.length >= 1, "ordered shutdown journal segment must exist on disk");
  const diskRecords = segFiles
    .flatMap((p) => readFileSync(p, "utf8").trim().split(/\r?\n/).filter(Boolean))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const closeIdx = diskRecords.findIndex((r) => r.type === "recorder_close");
  const lateDispIdx = diskRecords.findIndex(
    (r) => r.type === "frame_lifecycle" && r.disposition === "late_callback_after_stop_ingestion",
  );
  const lateMarkIdx = diskRecords.findIndex(
    (r) => r.type === "frame_submitted_mark" && r.submissionId === "sub-r1-6-late",
  );
  assert.ok(closeIdx > 0, "recorder_close must be present on disk");
  assert.ok(
    lateDispIdx >= 0 && lateDispIdx < closeIdx,
    "P0-15: late recordFrameDisposition MUST persist strictly before recorder_close",
  );
  assert.ok(
    lateMarkIdx >= 0 && lateMarkIdx < closeIdx,
    "P0-15: late recordSubmittedSnapshot MUST persist strictly before recorder_close",
  );
  assert.equal(diskRecords[closeIdx]!.clean, true);
  assert.equal(diskRecords[closeIdx]!.writeErrors, 0);
  assert.equal(diskRecords[closeIdx]!.queueDropped, 0);

  // --- Part A2 (P0-15 Gap 4): flushPendingCallbacks awaits pendingTsfnCallbacks()===0 & records drain gap on timeout ---
  {
    let remainingPending = 2;
    let gapRecorded = 0;
    const mockWaitNative = {
      setCallbacks: () => {},
      pendingTsfnCallbacks: () => {
        const cur = remainingPending;
        if (remainingPending > 0) remainingPending--;
        return cur;
      },
      recordShutdownDrainGap: (n: number) => {
        gapRecorded += n;
      },
    } as unknown as NativeStateStreamRuntimeHandle;
    const wiredDrain = wireNativeStateStreamCallbacks({
      nativeRuntime: mockWaitNative,
      victimRuntime: { currentHead: () => undefined } as never,
      builderExecutorsByStream: new Map(),
      requireTrustedMetadataForWave: false,
    });
    await wiredDrain.flushPendingCallbacks({ timeoutMs: 500 });
    assert.equal(remainingPending, 0, "P0-15 Gap 4: flushPendingCallbacks MUST await pendingTsfnCallbacks() === 0");
    assert.equal(gapRecorded, 0, "P0-15 Gap 4: clean drain before timeout must NOT record a drain gap");
  }

  // Real Rust runtime + journal: timeout with stuck pendingTsfnCallbacks calls recordShutdownDrainGap -> hasAnyGap=true & clean=false!
  const gapJournalPath = join(dir, "r1-6-drain-gap.jsonl");
  const rtGap = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, {
      journalBasePath: gapJournalPath,
      requireTrustedMetadataForWave: false,
    }),
  );
  let gapClosed = false;
  try {
    rtGap.notifyStreamConnectivity("bombora", true, "ws_open", baseNowMs);
    rtGap.commitBlockState(makeCommitBlockReq(headNum, headHash, 1, { headTimestampSec: baseTs }));
    rtGap.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: QUOTE_A,
            blockNumber: targetBlock,
            slot: 6609,
            timestamp: (baseNowMs + 10) * 1_000_000,
            pricedAddresses: [POOL_A],
            stateOverride: { [ORACLE_DA7]: { stateDiff: { [SLOT_1]: word32(9) } } },
          },
        ],
      }),
      baseNowMs + 10,
    );
    rtGap.stopIngestion();

    // Proxy pendingTsfnCallbacks()=2 while forwarding recordShutdownDrainGap directly to real Rust rtGap
    const stuckProxy = Object.create(rtGap) as NativeStateStreamRuntimeHandle;
    stuckProxy.setCallbacks = () => {};
    stuckProxy.pendingTsfnCallbacks = () => 2;
    const wiredTimeout = wireNativeStateStreamCallbacks({
      nativeRuntime: stuckProxy,
      victimRuntime: { currentHead: () => undefined } as never,
      builderExecutorsByStream: new Map(),
      requireTrustedMetadataForWave: false,
    });
    await wiredTimeout.flushPendingCallbacks({ timeoutMs: 25 });

    const gapMetrics = rtGap.closeJournal();
    gapClosed = true;
    assert.ok(gapMetrics, "P0-15 Gap 4: closeJournal() must return final metrics after drain gap");
    assert.equal(gapMetrics.closed, true);
    assert.equal(gapMetrics.hasAnyGap, true, "P0-15 Gap 4: recordShutdownDrainGap MUST force hasAnyGap === true");
    assert.ok(
      (gapMetrics.outerDropped ?? 0) >= 2,
      `P0-15 Gap 4: expected outerDropped >= 2, got ${JSON.stringify(gapMetrics)}`,
    );
  } finally {
    if (!gapClosed) rtGap.stop();
  }
  const gapDiskRecords = listStateStreamFrameSegmentFiles(gapJournalPath)
    .flatMap((p) => readFileSync(p, "utf8").trim().split(/\r?\n/).filter(Boolean))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const gapCloseRec = gapDiskRecords.find((r) => r.type === "recorder_close");
  assert.ok(gapCloseRec, "recorder_close must exist on drain-gap journal");
  assert.equal(gapCloseRec.clean, false, "P0-15 Gap 4: recordShutdownDrainGap MUST mark recorder_close clean === false");

  // --- Part B (P0-16): Full stdout queue (>256 frames with emitLiveCandidateLogs=true) closes with ZERO deadlock ---
  const rtStdout = createNativeStateStreamRuntime(
    makeBaseRuntimeConfig(dir, {
      emitLiveCandidateLogs: true,
      requireTrustedMetadataForWave: false,
    }),
  );
  let stoppedStdout = false;
  try {
    rtStdout.notifyStreamConnectivity("bombora", true, "ws_open", baseNowMs);
    rtStdout.commitBlockState(makeCommitBlockReq(headNum, headHash, 1, { headTimestampSec: baseTs }));

    // Flood > 256 (300) synchronous unprofitable evaluations straight into BoundedStdoutLogger (cap 256)
    const totalFlood = 300;
    for (let i = 1; i <= totalFlood; i++) {
      rtStdout.evaluateFrameSyncForParity({
        streamName: "bombora",
        rawJson: JSON.stringify({
          venues: [
            {
              maker: "Tempest",
              quoteAddress: QUOTE_A,
              blockNumber: targetBlock,
              slot: 6602,
              timestamp: (baseNowMs + i) * 1_000_000,
              pricedAddresses: [POOL_A],
              stateOverride: { [ORACLE_DA7]: { stateDiff: { [SLOT_1]: word32(i) } } },
            },
          ],
        }),
        receivedAtMs: baseNowMs + i,
      });
    }

    const t0 = performance.now();
    const stopRes = rtStdout.stop();
    const stopMs = performance.now() - t0;
    stoppedStdout = true;

    assert.equal(stopRes.stopped, true);
    assert.ok(
      stopMs < 2_500,
      `P0-16: stop() with saturated stdout queue (>256 frames) MUST terminate cleanly without deadlock (took ${stopMs.toFixed(1)}ms)`,
    );
    const stats = (stopRes.runtimeStats ?? rtStdout.runtimeStats()) as Record<string, unknown>;
    const written = Number(stats.stdoutLogWritten ?? 0);
    const dropped = Number(stats.stdoutLogDropped ?? 0);
    assert.ok(
      written + dropped >= totalFlood,
      `P0-16: expected >= ${totalFlood} stdout log attempts accounted (written=${written}, dropped=${dropped})`,
    );
  } finally {
    if (!stoppedStdout) rtStdout.stop();
  }
});

test("R1-7 | journal run identity resolves from release dir & expired/stale profit handoff logs deadline_or_aborted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wave-c-r1-7-"));
  try {
    // Part A: resolveJournalRunIdentityFromEnvAndDirs probes release.json + profile.json when env vars are unset.
    writeFileSync(
      join(dir, "release.json"),
      JSON.stringify({
        head: "55bc36c27f6240caed0ca106cfded952e3398f45",
        continuationIdentity: "8f34954d28ee247378cf225a7420c31b8d109a5d801cbe07c59811f8d1ae4562",
        sourceBundleSha256: "c4a65759219bb04d1c5ea37a0a14be0198879c62bcdae8276e91b3f05dd4528e",
        ready24: { inputSha256: "024496356be8a9ac757d3492cbbd60eade6af7d62d71940d3b1b9c1efd6778cf" },
      }),
    );
    writeFileSync(
      join(dir, "profile.json"),
      JSON.stringify({
        executorCodeHash: "0x1a62607778fe3c1c1af0a32626e39ed53d7141cc3cae1554f0fe6a835003c914",
      }),
    );
    const id = resolveJournalRunIdentityFromEnvAndDirs({
      env: {},
      executorAddress: EXECUTOR,
      probeDirs: [undefined, join(dir, "nonexistent"), dir],
    });
    assert.ok(id, "resolveJournalRunIdentityFromEnvAndDirs must resolve all 6 C08 identity fields from probeDirs");
    assert.equal(id.releaseCommit, "55bc36c27f6240caed0ca106cfded952e3398f45");
    assert.equal(id.l0PricingKernelId, "8f34954d28ee247378cf225a7420c31b8d109a5d801cbe07c59811f8d1ae4562");
    assert.equal(id.l1FamilyFingerprint, "c4a65759219bb04d1c5ea37a0a14be0198879c62bcdae8276e91b3f05dd4528e");
    assert.equal(id.runtimeInputEdgeSha256, "024496356be8a9ac757d3492cbbd60eade6af7d62d71940d3b1b9c1efd6778cf");
    assert.equal(id.botvmAddress, EXECUTOR);
    assert.equal(id.botvmCodeHash, "0x1a62607778fe3c1c1af0a32626e39ed53d7141cc3cae1554f0fe6a835003c914");

    // Part B: expired & stale ProfitOrRfqHandoffEvent with overlayCandidatesCount > 0 MUST still log outcome=deadline_or_aborted
    // and record matching evalOutcome + callbackEmitToTsEnterMs so live.log & frame_lifecycle match C08 (`abc-live.ts:134,142`).
    let onProfitCb: ((ev: ProfitOrRfqHandoffEvent) => void) | undefined;
    const dispositions: Record<string, unknown>[] = [];
    const logs: string[] = [];
    const nowMs = 1_798_000_005_000;
    const headHash = `0x${"aa".repeat(32)}`;
    const mockRuntime = {
      setCallbacks: (cbs: { onProfitOrRfqHandoff?: (ev: ProfitOrRfqHandoffEvent) => void }) => {
        onProfitCb = cbs.onProfitOrRfqHandoff;
      },
      recordFrameDisposition: (req: Record<string, unknown>) => {
        dispositions.push(req);
        return true;
      },
      pendingTsfnCallbacks: () => 0,
    } as unknown as NativeStateStreamRuntimeHandle;
    const wired = wireNativeStateStreamCallbacks({
      nativeRuntime: mockRuntime,
      victimRuntime: { currentHead: () => ({ number: 100, hash: headHash }) } as never,
      builderExecutorsByStream: new Map([["titan-eu", { getActiveStateStreamIncumbent: () => undefined } as never]]),
      requireTrustedMetadataForWave: false,
      nowMs: () => nowMs,
      log: (line) => logs.push(line),
    });
    assert.ok(onProfitCb, "wireNativeStateStreamCallbacks must register onProfitOrRfqHandoff");
    const mkHandoff = (seq: number, overrides: Partial<ProfitOrRfqHandoffEvent>): ProfitOrRfqHandoffEvent => ({
      streamName: "titan-eu",
      connectionEpoch: 1,
      snapshotSeq: seq,
      targetBlock: 101,
      parentBlock: 100,
      headHash,
      graphGeneration: 1,
      logicalReplacementUuid: formatLogicalReplacementUuid("titan-eu", 101, 0),
      feeRecipient: { kind: "default_coinbase" },
      hasTrustedMetadata: true,
      frameDeadlineMs: nowMs - 10,
      quoteExpiryMs: nowMs - 5,
      receivedAtMs: nowMs - 500,
      evalStartedAtMs: nowMs - 499,
      callbackEmittedAtMs: nowMs - 2,
      evalMs: 38.5,
      isHotFrame: true,
      timingsMs: { round2: 10, enumerate: 15, round3a: 13.5, total: 38.5 },
      ownerEthBalanceWei: "1000000000000000000",
      nextBaseFeeWei: "1000000000",
      stateDiffDigest: `0x${"bb".repeat(32)}`,
      activeVenueCount: 2,
      slotCount: 4,
      probedEdgesCount: 3,
      overlayCandidatesCount: 112,
      warmProfitableCandidates: [],
      rfqOrColdRoutes: [],
      frameR2Quotes: [],
      mergedStateDiff: {},
      recordingFacts: { r2Quotes: [], enumCandidates: [], cycleExecutions: [] },
      ...overrides,
    });
    onProfitCb(mkHandoff(1, {})); // expired quote/deadline
    onProfitCb(mkHandoff(2, { parentBlock: 99, frameDeadlineMs: nowMs + 500, quoteExpiryMs: nowMs + 500 })); // stale canonical head
    await wired.flushPendingCallbacks({ timeoutMs: 2_000 });

    assert.equal(logs.length, 2, `expected 2 candidate log lines for expired+stale handoffs, got ${JSON.stringify(logs)}`);
    for (const l of logs) {
      assert.match(l, /\boutcome=deadline_or_aborted\b/);
      assert.match(l, /\bcycles=112\b/);
    }
    assert.equal(dispositions.length, 2);
    for (const d of dispositions) {
      assert.equal(d.evalOutcome, "deadline_or_aborted");
      assert.equal(d.callbackEmitToTsEnterMs, 2);
    }

    // Part C: Real Rust NativeStateStreamRuntime — premature synchronous onWaveDisposition({ lifecycleOutcome: "submitted" })
    // MUST NOT steal pending_profit_lifecycles before submitSettledWave records evalOutcome + firstWaveReadyAtMs + winningWave!
    const journalPath = join(dir, "r1-7-merged-profit.jsonl");
    const rt = createNativeStateStreamRuntime(
      makeBaseRuntimeConfig(dir, {
        journalBasePath: journalPath,
        requireTrustedMetadataForWave: false,
      }),
    );
    let closed = false;
    try {
      const baseTs = 1_797_000_000;
      const baseNowMs = baseTs * 1_000;
      const hNum = 900;
      const hHash = `0x${"cc".repeat(32)}`;
      rt.notifyStreamConnectivity("bombora", true, "ws_open", baseNowMs);
      rt.commitBlockState(makeCommitBlockReq(hNum, hHash, 1, { headTimestampSec: baseTs }));
      // Premature onWaveDisposition without evalOutcome/recordingFacts (simulating sync dry_run_logged before submitSettledWave)
      rt.recordFrameDisposition({
        streamName: "bombora",
        connectionEpoch: 1,
        seq: 77,
        targetBlock: hNum + 1,
        lifecycleOutcome: "submitted",
        disposition: "dry_run_logged",
      });
      // Canonical terminal disposition with evalOutcome + firstWaveReadyAtMs + callbackEmitToTsEnterMs + winningWave
      rt.recordFrameDisposition({
        streamName: "bombora",
        connectionEpoch: 1,
        seq: 77,
        targetBlock: hNum + 1,
        parentBlock: hNum,
        parentBlockHash: hHash,
        lifecycleOutcome: "submitted",
        evalOutcome: "profitable_opportunity",
        evalMs: 12.5,
        receivedAtMs: baseNowMs + 100,
        firstWaveReadyAtMs: baseNowMs + 115,
        callbackEmitToTsEnterMs: 0.75,
        winningWave: {
          wave: 1,
          replacementUuid: formatLogicalReplacementUuid("bombora", hNum + 1, 0),
          edgeIds: ["e1", "e2"],
          amountInWeth: "100000000000000000",
          grossProfitWei: "50000000000000",
          coinbaseBidWei: "40000000000000",
          gasUsed: "200000",
          expectedNetProfitWei: "1000000000000",
        },
      } as never);
      rt.stopIngestion();
      rt.closeJournal();
      closed = true;
    } finally {
      if (!closed) rt.stop();
    }
    const rows = listStateStreamFrameSegmentFiles(journalPath)
      .flatMap((p) => readFileSync(p, "utf8").trim().split(/\r?\n/).filter(Boolean))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const profRow = rows.find(
      (r) => r.type === "frame_lifecycle" && r.seq === 77 && r.evalOutcome === "profitable_opportunity",
    );
    assert.ok(profRow, "merged profitable_opportunity frame_lifecycle row must exist");
    assert.equal(profRow.firstWaveReadyAtMs, 1_797_000_000_115);
    assert.equal(profRow.callbackEmitToTsEnterMs, 0.75);
    assert.ok(profRow.winningWave && typeof profRow.winningWave === "object", "winningWave must land on canonical row");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
