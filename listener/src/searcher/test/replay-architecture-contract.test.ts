import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import ts from "typescript";

import {
  builderStateStreamSourceFacadeViolations,
  checkPureRustSourceText,
  executionBoundaryViolations,
  PURE_RUST_ZERO_JSON_VALUE_MODULES,
  PURE_RUST_ZERO_NAPI_MODULES,
  pureRustCoreViolations,
  RUST_MODULE_LINE_BUDGETS,
  SHARED_CAPABILITY_OWNERS,
  sharedCapabilityOwnerViolations,
  singleLineTeardownViolations,
} from "./execution-boundary.js";
import { liveContinuationFiles } from "../blockscan-live-continuation.js";
import {
  classifyWinnerPools,
  computeAtomicWinRate,
  filterSubsumedNestedConversionEdges,
  triageCompetitorTx,
} from "../competitor-triage.js";
import { stage3ReplayTarget } from "../live-dryrun-replay-cli.js";
import { buildLiveRunGapReport, diffLiveRunGapReports } from "../live-run-gap-report.js";
import {
  loadLiveRunVictimGroups,
  lookupFlightRecorderTrace,
  readLiveRunFlightRecorder,
} from "../live-run-victim-selector.js";
import {
  decodeOrderflowBuffer,
  encodeOrderflowRecord,
  ObservedOrderflowJournal,
} from "../orderflow/observed-orderflow-journal.js";
import { createOrderflowObserver } from "../orderflow/orderflow-observer.js";
import {
  readFlightRecorderDir,
  STAGE_ID,
  STALL_CODE,
  VictimFlightRecorder,
} from "../backrun/victim-flight-recorder.js";
import {
  DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
} from "../runtime/builder-state-stream-trigger.js";
import { createNativeStateStreamRuntime } from "../simulator/rust-revm-state-bridge.js";
import {
  buildFamilyCallFoldingPolicy,
  isDeclaredWrapperOrStatelessRouter,
  loadProductionFamilyCallFoldingPolicy,
} from "../venues/selector-family-call-folding.js";
import { validateSelectorTouchedScopes } from "../venues/selector-native-definition.js";
import { compileTouchedSource } from "../build-selector-execution-source.js";

const runExecFile = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const SEARCHER_DIR = resolve(THIS_DIR, "..");
const LISTENER_DIR = resolve(SEARCHER_DIR, "..", "..");
const REPO_ROOT = resolve(LISTENER_DIR, "..");

const CLI_FILE = "live-dryrun-replay-cli.ts";
const CORE_FILE = "competitor-triage.ts";
const GAP_FILE = "live-run-gap-report.ts";
const SELECTOR_FILE = "live-run-victim-selector.ts";
const MIXED_TRIGGER_FILE = "runtime/public-mempool-backrun-trigger.ts";
const SOLO_TRIGGER_FILE = "runtime/mev-blocker-backrun-trigger.ts";

const CHANNELS = ["public-mempool", "mev-blocker", "servo", "mev-share"] as const;
const NOW_MS = 1_797_950_000_000;

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const SWAP_TOPIC = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";

const addrByte = (byte: string): string => "0x" + byte.repeat(20);
const hashByte = (n: number): string => "0x" + n.toString(16).padStart(2, "0").repeat(32);
const wordHex = (x: bigint | number | string): string => BigInt(x).toString(16).padStart(64, "0");
const toHex = (x: bigint | number): string => "0x" + x.toString(16);
const padTopic = (x: bigint | number | string): string => "0x" + wordHex(x);

const POOL1 = addrByte("44");
const POOL2 = addrByte("55");
const MINER = addrByte("aa");
const BOT = addrByte("88");
const ETHER = 10n ** 18n;

const readText = (p: string): string => readFileSync(p, "utf8");
const readSearcherCode = (rel: string): string => readText(join(SEARCHER_DIR, rel));
const hasSearcherFile = (rel: string): boolean => existsSync(join(SEARCHER_DIR, rel));
const readJson = (p: string): any => {
  assert.ok(existsSync(p), `missing file ${p}`);
  return JSON.parse(readText(p));
};
const makeTempDir = (t: test.TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), "mev-replay-arch-contract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// --- AST helpers ---
const parseTree = (rel: string): ts.SourceFile =>
  ts.createSourceFile(rel, readSearcherCode(rel), ts.ScriptTarget.Latest, true);

function collectNodes(source: ts.Node, match: (n: ts.Node) => boolean): ts.Node[] {
  const found: ts.Node[] = [];
  const walk = (n: ts.Node): void => {
    if (match(n)) found.push(n);
    ts.forEachChild(n, walk);
  };
  walk(source);
  return found;
}

const leafName = (n: ts.Node): string =>
  ts.isIdentifier(n) ? n.text : ts.isPropertyAccessExpression(n) ? n.name.text : "";

const findCalls = (source: ts.Node, name: string): ts.CallExpression[] =>
  collectNodes(source, (n) => ts.isCallExpression(n) && leafName(n.expression) === name) as ts.CallExpression[];

const findProps = (source: ts.Node, name: string): Array<ts.PropertyAssignment | ts.ShorthandPropertyAssignment> =>
  collectNodes(
    source,
    (n) =>
      (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) &&
      (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) &&
      n.name.text === name,
  ) as Array<ts.PropertyAssignment | ts.ShorthandPropertyAssignment>;

function collectImportSpecs(source: ts.Node): string[] {
  const items: string[] = [];
  for (const n of collectNodes(
    source,
    (x) => ts.isImportDeclaration(x) || ts.isExportDeclaration(x) || ts.isCallExpression(x),
  )) {
    const ref = ts.isCallExpression(n)
      ? n.expression.kind === ts.SyntaxKind.ImportKeyword || leafName(n.expression) === "require"
        ? n.arguments[0]
        : null
      : n.moduleSpecifier;
    if (ref && ts.isStringLiteralLike(ref)) items.push(ref.text);
  }
  return items;
}

function walkSearcherSources(dir: string): string[] {
  return readdirSync(join(SEARCHER_DIR, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    return e.isDirectory()
      ? walkSearcherSources(rel)
      : e.isFile() && /\.[mc]?[tj]s$/.test(rel) && !rel.includes(".test.")
        ? [rel]
        : [];
  });
}

// --- Synthetic block, RPC, artifact & FlightRecorder fixtures ---
const makeTransferLog = (address: string, s: string, d: string, v: bigint) => ({
  address,
  topics: [TRANSFER_TOPIC, padTopic(s), padTopic(d)],
  data: padTopic(v),
});

const makeSwapLog = (address: string, a: bigint | number, b: bigint | number, c: bigint | number, d: bigint | number, who = BOT) => ({
  address,
  topics: [SWAP_TOPIC, padTopic(who), padTopic(who)],
  data: "0x" + [a, b, c, d].map(wordHex).join(""),
});

const makeSendCall = (token: string, from: string, to: string, amount: bigint) => ({
  type: "CALL",
  from,
  to: token,
  input: "0xa9059cbb" + wordHex(to) + wordHex(amount),
  output: padTopic(1),
});

const makeSwapCall = (pool: string, token: string, x: bigint, y: bigint) => ({
  type: "CALL",
  from: BOT,
  to: pool,
  input: "0x022c0d9f" + [x, y, BOT, 128, 0].map(wordHex).join(""),
  calls: [makeSendCall(token, pool, BOT, x || y)],
});

function flattenCallTrace(f: any, tx: any, path: number[] = []): any[] {
  return [
    {
      type: "call",
      transactionHash: tx.hash,
      transactionPosition: Number(tx.transactionIndex),
      traceAddress: path,
      action: {
        callType: "call",
        from: f.from,
        to: f.to,
        input: f.input,
        value: f.value ?? "0x0",
        gas: "0xf4240",
      },
      result: { gasUsed: "0x30d40", output: f.output ?? "0x" },
    },
    ...(f.calls ?? []).flatMap((c: any, i: number) => flattenCallTrace(c, tx, path.concat(i))),
  ];
}

interface SyntheticBlockFixture {
  readonly number: number;
  readonly block: any;
  readonly receipts: any[];
  readonly traces: any[];
  readonly parity: any[];
  readonly from: string;
  readonly arbHash: string;
  readonly victims: string[];
  readonly catalog: Map<string, { address: string; quarantined: boolean; selectors: string[]; protocol: string }>;
  readonly simulate: (calls: any[]) => any[];
  readonly payment: bigint;
  readonly gross: bigint;
}

function makeBlock(opts: {
  number?: number;
  predecessors?: number;
  gross?: bigint;
  top?: bigint | null;
  oneWay?: boolean;
  quarantine?: boolean;
  tip?: bigint;
  bribe?: bigint;
} = {}): SyntheticBlockFixture {
  const number = opts.number ?? 200;
  const predecessors = opts.predecessors ?? 0;
  const gross = opts.gross ?? 2n * 10n ** 15n;
  const top = opts.top === undefined ? gross : opts.top;
  const oneWay = opts.oneWay ?? false;
  const quarantine = opts.quarantine ?? false;
  const tip = opts.tip ?? 1n;
  const bribe = opts.bribe ?? 0n;

  const offset = number - 200;
  const from = addrByte((33 + offset).toString(16));
  const arbHash = hashByte(176 + offset);
  const block: any = {
    number: toHex(number),
    miner: MINER,
    baseFeePerGas: toHex(500_000_000n),
    hash: hashByte(100 + offset),
    parentHash: hashByte(99 + offset),
    timestamp: "0x67000000",
    mixHash: hashByte(85),
    transactions: [],
  };
  const receipts: any[] = [];
  const traces: any[] = [];
  const parity: any[] = [];

  const appendTx = (h: string, txFrom: string, txTo: string, trace: any, logs: any[], priority = 0n) => {
    const transactionIndex = toHex(receipts.length);
    const tx = {
      hash: h,
      from: txFrom,
      to: txTo,
      input: trace.input,
      value: "0x0",
      gas: "0xf4240",
      transactionIndex,
      blockNumber: block.number,
      blockHash: block.hash,
      nonce: "0x1",
      gasPrice: toHex(500_000_000n + priority),
    };
    block.transactions.push(tx);
    receipts.push({
      transactionHash: h,
      transactionIndex,
      blockNumber: block.number,
      blockHash: block.hash,
      from: txFrom,
      to: txTo,
      status: "0x1",
      gasUsed: "0x40000",
      effectiveGasPrice: tx.gasPrice,
      logs: logs.map((l, i) => ({ ...l, logIndex: toHex(16 * receipts.length + i), transactionHash: h })),
    });
    traces.push({ txHash: h, result: trace });
    parity.push(...flattenCallTrace(trace, tx));
  };

  const victims: string[] = [];
  for (let i = 0; i < predecessors; i++) {
    const h = hashByte(10 + 4 * offset + i);
    const user = addrByte((70 + 4 * offset + i).toString(16));
    victims.push(h);
    appendTx(
      h,
      user,
      POOL1,
      { type: "CALL", from: user, to: POOL1, input: "0x022c0d9f" },
      [makeSwapLog(POOL1, 1000, 0, 0, 100, user)],
    );
  }

  const a = 10n * ETHER;
  const b = 30_000_000_000n;
  const logsFor = (value: bigint) => [
    makeTransferLog(WETH, BOT, POOL1, a),
    makeTransferLog(USDC, POOL1, BOT, b),
    makeSwapLog(POOL1, 0, a, b, 0),
    ...(oneWay
      ? []
      : [
          makeTransferLog(USDC, BOT, POOL2, b),
          makeTransferLog(WETH, POOL2, BOT, a + value),
          makeSwapLog(POOL2, b, 0, 0, a + value),
        ]),
  ];
  const trace = {
    type: "CALL",
    from,
    to: BOT,
    input: "0xabcdef01",
    calls: [
      makeSendCall(WETH, BOT, POOL1, a),
      makeSwapCall(POOL1, USDC, b, 0n),
      ...(oneWay ? [] : [makeSendCall(USDC, BOT, POOL2, b), makeSwapCall(POOL2, WETH, 0n, a + gross)]),
      ...(bribe ? [{ type: "CALL", from: BOT, to: MINER, value: toHex(bribe), input: "0x" }] : []),
    ],
  };
  appendTx(arbHash, from, BOT, trace, logsFor(gross), tip);

  const catalog = new Map(
    [POOL1, POOL2].map((p) => [
      p,
      { address: p, quarantined: quarantine && p === POOL2, selectors: ["0x022c0d9f"], protocol: "univ2" },
    ]),
  );

  const simulate = (calls: any[]) => {
    const prefixed = calls.length > 1;
    return [
      {
        calls: calls.map((_, i) =>
          i < calls.length - 1
            ? { status: "0x1", logs: receipts[i]!.logs }
            : top === null && !prefixed
              ? { status: "0x0", logs: [] }
              : { status: "0x1", logs: logsFor(prefixed ? gross : top!) },
        ),
      },
    ];
  };

  return {
    number,
    block,
    receipts,
    traces,
    parity,
    from,
    arbHash,
    victims,
    catalog,
    simulate,
    payment: tip * 262_144n + bribe,
    gross,
  };
}

function rpcFor(blocks: readonly SyntheticBlockFixture[]) {
  const byNum = new Map(blocks.map((b) => [b.number, b]));
  const all = blocks.flatMap((b) => b.block.transactions);
  const log: string[] = [];
  const unknown: string[] = [];

  async function rpc(method: string, p: any[] = []): Promise<any> {
    log.push(method);
    const b = () => byNum.get(Number(p[0]));
    switch (method) {
      case "eth_chainId":
        return "0x1";
      case "eth_blockNumber":
        return blocks.at(-1)!.block.number;
      case "eth_getBlockByNumber":
        return b()?.block ?? null;
      case "eth_getBlockReceipts":
        return b()?.receipts ?? null;
      case "eth_getTransactionByHash":
        return all.find((t) => t.hash === p[0]) ?? null;
      case "eth_getTransactionReceipt":
        return blocks.flatMap((x) => x.receipts).find((r) => r.transactionHash === p[0]) ?? null;
      case "debug_traceBlockByNumber":
        return p[1]?.tracer === "prestateTracer" ? [] : (b()?.traces ?? []);
      case "debug_traceTransaction":
        return blocks.flatMap((x) => x.traces).find((t) => t.txHash === p[0])?.result ?? null;
      case "trace_block":
        return b()?.parity ?? [];
      case "trace_transaction":
        return blocks.flatMap((x) => x.parity).filter((t) => t.transactionHash === p[0]);
      case "eth_getCode":
        return "0x";
      case "eth_simulateV1": {
        const batch = p[0].blockStateCalls[0];
        const n = Number(batch.blockOverrides?.number ?? Number(p[1]) + 1);
        assert.ok(byNum.has(n), "simulated target block out of fixture bounds");
        return byNum.get(n)!.simulate(batch.calls);
      }
      default:
        unknown.push(method);
        throw new Error(`unexpected RPC ${method}`);
    }
  }

  return {
    rpc,
    log,
    unknown,
    cache: new Map(blocks.map((b) => [b.number, { block: b.block, receipts: b.receipts }])),
  };
}

const makeSubmission = (h: string, n = 200) => ({
  targetBlock: n,
  victimTxHash: h,
  coinbaseBidWei: "1000000",
  grossProfitWeth: "5000000",
  gasUsed: "200000",
  channel: "mev-blocker",
});

const makeOrderflowEvent = (
  h: string,
  n = 200,
  source: (typeof CHANNELS)[number] = "public-mempool",
  drop = false,
) => ({
  kind: (drop ? "tx_filtered_drop" : "tx_admitted") as "tx_filtered_drop" | "tx_admitted",
  hash: h,
  headBlock: n - 1,
  source,
  seenAtMs: NOW_MS + 1000 * (n - 200),
  dropReason: (drop ? "unmatched_address" : "none") as "unmatched_address" | "none",
});

async function writeRunArtifacts(
  base: string,
  blocks: readonly SyntheticBlockFixture[],
  opts: { id?: string; frames?: number[]; submissions?: any[]; observations?: any[] } = {},
) {
  const id = opts.id ?? "current";
  const run = join(base, `live-${id}`);
  const journal = join(base, `journal-${id}`);
  mkdirSync(run, { recursive: true });
  mkdirSync(journal, { recursive: true });
  const save = (file: string, v: unknown) => writeFileSync(join(run, file), JSON.stringify(v) + "\n");
  const lines = (file: string, rows: unknown[]) =>
    writeFileSync(join(run, file), rows.map((r) => JSON.stringify(r) + "\n").join(""));
  const start = blocks[0]!.number;
  const end = blocks.at(-1)!.number;
  save("permit.json", { status: "stopped", mode: "backrun", firstTargetBlock: start, lastTargetBlock: end });
  save("window.json", { activated: true, from: start, to: end });
  save(
    "sql-live-input.json",
    [...blocks[0]!.catalog].map(([target, m]) => ({
      target,
      selector: m.selectors[0],
      protocol: m.protocol,
      q: m.quarantined,
    })),
  );
  lines(
    "events.jsonl",
    blocks.map((b) => ({ blockNumber: b.number - 1, headerLagMs: 100, blockPricingMs: 100 })),
  );
  lines("backrun-shadow.jsonl", opts.submissions ?? []);
  lines(
    "state-stream-frames.jsonl",
    (opts.frames ?? []).map((n) => ({ parentBlock: n - 1, frame: { targetBlock: n, pricedAddresses: [POOL2] } })),
  );
  writeFileSync(
    join(journal, "segment-192.bin"),
    Buffer.concat((opts.observations ?? []).map((o) => encodeOrderflowRecord(o))),
  );
  return { run, journal, start, end };
}

async function runNativeRecorder(runDir: string, action: (r: VictimFlightRecorder) => void | Promise<void>) {
  const directory = join(runDir, "flight-recorder");
  const writer = new VictimFlightRecorder({ directory, enabled: true });
  try {
    assert.ok(writer.isActive(), "native FlightRecorder binary must be built in listener/");
    await action(writer);
  } finally {
    writer.close({ buildIndex: true });
  }
  return readFlightRecorderDir(directory);
}

async function runTriage(b: SyntheticBlockFixture, overrides: Record<string, unknown> = {}) {
  const mock = rpcFor([b]);
  const rec = await triageCompetitorTx({
    rpcUrl: "http://127.0.0.1:1",
    txHash: b.arbHash,
    rpcCall: mock.rpc,
    blockCache: mock.cache as any,
    ...overrides,
  });
  assert.deepEqual(mock.unknown, []);
  return rec;
}

async function runGap(
  blocks: readonly SyntheticBlockFixture[],
  files: { run: string; journal: string; start: number; end: number },
  extra: Record<string, unknown> = {},
) {
  const mock = rpcFor(blocks);
  const report = await buildLiveRunGapReport({
    spec: files.run,
    orderflowJournalDir: files.journal,
    fromBlock: files.start,
    toBlock: files.end,
    rpcCall: mock.rpc,
    catalogPoolStatus: blocks[0]!.catalog as any,
    victimMode: "block-bribed-atomic",
    ...extra,
  });
  assert.deepEqual(mock.unknown, []);
  return report;
}

function findOppByBlock(report: { opportunities: readonly any[] }, b: SyntheticBlockFixture) {
  const row = report.opportunities.find((r) => r.txHash === b.arbHash);
  assert.ok(row, `missing target tx for block ${b.number}`);
  return row;
}

// ============================================================================
// Group 1: Architecture & Permanent Drift-Prevention Gates (A01–A15)
// ============================================================================
describe("Architecture & Drift-Prevention Gates (A01-A15)", () => {
  const pkgScripts: Record<string, string> = readJson(join(LISTENER_DIR, "package.json")).scripts;

  test("A01 | Three main entrypoints call shared createProductionRuntime with read-only flags on non-live entries", () => {
    const mapping = {
      "searcher:live": "main.ts",
      "searcher:replay-live": CLI_FILE,
      "accept:protocols": "test/protocol-acceptance-cli.ts",
    };
    for (const [name, file] of Object.entries(mapping)) {
      assert.ok(pkgScripts[name]?.includes(`src/searcher/${file}`), `${name} drifted from ${file}`);
    }
    if (pkgScripts["searcher:competitor-gap"]) {
      assert.ok(pkgScripts["searcher:competitor-gap"].includes(CLI_FILE));
    }
    const acceptAst = parseTree(mapping["accept:protocols"]);
    assert.ok(findCalls(acceptAst, "runProtocolAcceptanceCli").length > 0);
    assert.ok(collectImportSpecs(acceptAst).some((x) => x.includes("protocol-acceptance-test")));

    for (const file of ["main.ts", CLI_FILE, "test/protocol-acceptance-test.ts"]) {
      const ast = parseTree(file);
      assert.ok(
        collectImportSpecs(ast).some((s) => /\/production-runtime\.[jt]s$/.test(s)),
        `${file} missing shared production-runtime import`,
      );
      const startupCalls = findCalls(ast, "createProductionRuntime");
      assert.ok(startupCalls.length > 0, `${file} must invoke createProductionRuntime`);
      if (file !== "main.ts") {
        for (const call of startupCalls) {
          for (const key of ["historicalReadOnly", "dryRunRecordOnly"]) {
            assert.ok(
              findProps(call, key).some(
                (p) => ts.isPropertyAssignment(p) && p.initializer.kind === ts.SyntaxKind.TrueKeyword,
              ),
              `${file} createProductionRuntime missing ${key}: true`,
            );
          }
        }
      }
    }
  });

  test("A02 | prebuild:live runs selector checks + lint, parallel replay files deleted, AGENTS/CLAUDE synced", () => {
    assert.match(pkgScripts["prebuild:live"] ?? "", /selector-sources:check/);
    assert.match(pkgScripts["prebuild:live"] ?? "", /searcher:lint/);
    assert.match(pkgScripts["searcher:lint"] ?? "", /test\/boundary\.ts/);
    assert.ok(!hasSearcherFile("backrun/victim-replay-engine.ts"));
    assert.ok(!existsSync(join(REPO_ROOT, "scripts/replay-victim.mjs")));
    assert.equal(readText(join(REPO_ROOT, "AGENTS.md")), readText(join(REPO_ROOT, "CLAUDE.md")));

    const found: string[] = [];
    const scan = (dir: string): void => {
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", "test", "tests", "__tests__"].includes(f.name)) continue;
        const p = join(dir, f.name);
        if (f.isDirectory()) scan(p);
        else if (
          f.isFile() &&
          /\.[mc]?[jt]sx?$/.test(f.name) &&
          !f.name.includes(".test.") &&
          /\bKNOWN_POOL_WRAPPER_PREFIXES\b/.test(readText(p))
        ) {
          found.push(p);
        }
      }
    };
    for (const dir of [join(LISTENER_DIR, "src"), join(REPO_ROOT, "scripts")]) {
      if (existsSync(dir)) scan(dir);
    }
    assert.deepEqual(found, []);
  });

  test("A03 | Live scope has zero offline analysis imports and zero trace RPC literals", () => {
    const files = [
      "main.ts",
      "production-runtime.ts",
      ...["runtime", "backrun", "execution", "orderflow", "detector"].flatMap(walkSearcherSources),
    ];
    const failures: string[] = [];
    for (const file of files) {
      const content = readSearcherCode(file);
      for (const v of executionBoundaryViolations(`src/searcher/${file}`, content)) {
        if (v.includes("[live-no-offline-analysis]")) failures.push(v);
      }
      const ast = parseTree(file);
      const offline = collectImportSpecs(ast).filter((x) =>
        /\/(competitor-triage|live-run-gap-report|live-run-victim-selector|live-dryrun-replay-cli|orderflow-evidence|call-tree-pool-folding)(\.[a-z]+)?$/.test(
          x,
        ),
      );
      if (offline.length > 0) failures.push(`${file} imports ${offline.join(",")}`);
      if (
        collectNodes(
          ast,
          (n) =>
            ts.isStringLiteralLike(n) &&
            /^(debug_traceBlockByNumber|debug_traceTransaction|trace_block|trace_transaction|trace_replayBlockTransactions|trace_replayTransaction)$/.test(
              n.text,
            ),
        ).length > 0
      ) {
        failures.push(`${file} references trace RPC`);
      }
    }
    assert.deepEqual(failures, []);
  });

  test("A04 | [live-no-offline-analysis] blocks forbidden Live filenames, static/dynamic imports, and trace RPCs", () => {
    const tag = "[live-no-offline-analysis]";
    for (const [file, text] of [
      ["backrun/victim-replay-engine.ts", "export const x = 0;"],
      ["detector/gap-report.ts", "export const x = 0;"],
      ["runtime/extra.ts", 'import { x } from "../competitor-triage.js";'],
      ["orderflow/extra.ts", 'export const go = () => import("../live-run-gap-report.js");'],
      ["execution/extra.ts", 'export const x = "debug_traceTransaction";'],
    ] as const) {
      assert.ok(
        executionBoundaryViolations(`src/searcher/${file}`, text).some((x) => x.includes(tag)),
        `${file} was not rejected`,
      );
    }
    assert.ok(
      !executionBoundaryViolations("src/searcher/runtime/ok.ts", "export const log = (w: any, v: any) => w.record(v);").some(
        (x) => x.includes(tag),
      ),
    );
  });

  test("A05 | All 4 real Collectors bind createOrderflowObserver and pass flightRecorder + orderflowJournal", () => {
    const defined = new Set<string>();
    for (const file of [MIXED_TRIGGER_FILE, SOLO_TRIGGER_FILE].filter(hasSearcherFile)) {
      const source = parseTree(file);
      const collectors = collectNodes(
        source,
        (n) =>
          ts.isNewExpression(n) &&
          /^(PublicMempoolWs|MevBlockerWs|ServoWs|MevShareSse)Collector$/.test(leafName(n.expression)),
      );
      for (const c of collectors) {
        defined.add(leafName((c as ts.NewExpression).expression));
        assert.equal(findProps(c, "onOrderflowObserved").length, 1, `${file} missing onOrderflowObserved`);
      }
      if (collectors.length > 0) {
        const sinks = findCalls(source, "createOrderflowObserver");
        assert.ok(sinks.length > 0, `${file} missing createOrderflowObserver`);
        for (const sink of sinks) {
          for (const key of ["flightRecorder", "orderflowJournal"]) {
            assert.ok(findProps(sink, key).length > 0, `${file} observer missing ${key}`);
          }
        }
        assert.ok(findCalls(source, "recordPreQueueDrop").length > 0, `${file} missing recordPreQueueDrop`);
      }
      const bypass = executionBoundaryViolations(`src/searcher/${file}`, readSearcherCode(file)).filter((v) =>
        v.includes("[orderflow-observer-single-sink]"),
      );
      assert.deepEqual(bypass, []);
    }
    assert.equal(defined.size, 4, "must cover all 4 orderflow collectors");
    const mainAst = parseTree("main.ts");
    assert.ok(
      findCalls(mainAst, "startPublicMempoolBackrunTrigger").some((c) => findProps(c, "flightRecorder").length > 0),
    );
  });

  test("A06 | Both mixed and standalone MEV Blocker triggers record terminal eval outcome (+ gate counterexample)", () => {
    for (const file of [MIXED_TRIGGER_FILE, SOLO_TRIGGER_FILE].filter(hasSearcherFile)) {
      const source = parseTree(file);
      if (findCalls(source, "evaluate").length === 0) continue;
      const writes = collectNodes(
        source,
        (n) =>
          ts.isCallExpression(n) &&
          /^(recordVictimEvaluation|recordEvaluation|recordEvaluationResult|recordVictimOutcome)$/.test(
            leafName(n.expression),
          ),
      );
      assert.ok(writes.length > 0, `${file} evaluates without recording terminal outcome`);
    }
    const bad = executionBoundaryViolations(
      "src/searcher/runtime/fake-trigger.ts",
      "export const run = (ev: any, tx: any) => ev.evaluate(tx);",
    );
    assert.ok(bad.some((x) => x.includes("[trigger-eval-terminal-recording]")));
  });

  test("A07 | [orderflow-observer-single-sink] blocks inline, alias, method, and direct Journal writes", () => {
    const file = "src/searcher/runtime/contract-trigger.ts";
    const tag = "[orderflow-observer-single-sink]";
    for (const bad of [
      "{ onOrderflowObserved: (ev: any) => save(ev) }",
      "{ onOrderflowObserved: custom }",
      "{ onOrderflowObserved(ev: any) { save(ev); } }",
      "{ onOrderflowObserved }",
    ]) {
      assert.ok(executionBoundaryViolations(file, `export const opts = ${bad};`).some((x) => x.includes(tag)), bad);
    }
    assert.ok(executionBoundaryViolations(file, "j.recordTxEvent(1, ev);").some((x) => x.includes(tag)));
    const ok =
      "const o = createOrderflowObserver({ flightRecorder, orderflowJournal }); export const x = { onOrderflowObserved: o.onOrderflowObserved };";
    assert.ok(!executionBoundaryViolations(file, ok).some((x) => x.includes(tag)));
  });

  test("A08 | [replay-no-hardcoded-protocol-wrappers] blocks hardcoded prefixes/selectors and enforces single loader", () => {
    const tag = "[replay-no-hardcoded-protocol-wrappers]";
    for (const file of [CLI_FILE, CORE_FILE, GAP_FILE, SELECTOR_FILE, "venues/call-tree-pool-folding.ts"].filter(hasSearcherFile)) {
      const real = executionBoundaryViolations(`src/searcher/${file}`, readSearcherCode(file)).filter((x) =>
        x.includes(tag),
      );
      assert.deepEqual(real, []);
      for (const bad of [
        'export const a = (x: string) => x.startsWith("0xe8447019");',
        'const KNOWN_POOL_WRAPPER_PREFIXES = ["0x30a88bf8"];',
        'const KNOWN_SWAP_SELECTORS = new Set(["0x9908fc8b"]);',
      ]) {
        assert.ok(executionBoundaryViolations(`src/searcher/${file}`, bad).some((x) => x.includes(tag)), bad);
      }
    }
    const policyAst = parseTree("venues/selector-family-call-folding.ts");
    assert.ok(findCalls(policyAst, "loadStrictProductionFamilyPlugins").length > 0);
    assert.equal(
      collectNodes(policyAst, (n) => ts.isStringLiteralLike(n) && n.text.endsWith("touched.json")).length,
      0,
    );
  });

  test("A09 | Gap consumes canonical analysis only (no tag-derived strategy, no block-trace RPC, + gate check)", () => {
    const real = executionBoundaryViolations(`src/searcher/${GAP_FILE}`, readSearcherCode(GAP_FILE)).filter((x) =>
      x.includes("[gap-no-source-derived-strategy]"),
    );
    assert.deepEqual(real, []);
    const badTag = executionBoundaryViolations(
      `src/searcher/${GAP_FILE}`,
      'export const k = backrunTriggerSources.length > 0 ? "BACKRUN" : "BLOCKSCAN";',
    );
    assert.ok(badTag.some((x) => x.includes("[gap-no-source-derived-strategy]")));
    const badTrace = executionBoundaryViolations(
      `src/searcher/${GAP_FILE}`,
      'export const f = (rpc: any) => rpc("debug_traceBlockByNumber", []);',
    );
    assert.ok(badTrace.some((x) => x.includes("[gap-no-source-derived-strategy]")));
  });

  test("A10 | analyze-address-live-coverage.ts is library-only with no standalone process.argv CLI", () => {
    const file = "analyze-address-live-coverage.ts";
    assert.deepEqual(
      executionBoundaryViolations(`src/searcher/${file}`, readSearcherCode(file)).filter((x) =>
        x.includes("[no-parallel-address-cli]"),
      ),
      [],
    );
    const badCli = executionBoundaryViolations(
      `src/searcher/${file}`,
      "if (process.argv[1]) { main(); }",
    );
    assert.ok(badCli.some((x) => x.includes("[no-parallel-address-cli]")));
  });

  test("A11 | Read-only offline attribution / call-folding / observer modules stay outside L0 pricing fingerprint", () => {
    const files = liveContinuationFiles().map(([p]) => p);
    assert.ok(files.includes("searcher/blockscan-live-continuation.ts"));
    const banned = new Set(
      [
        CLI_FILE,
        CORE_FILE,
        GAP_FILE,
        SELECTOR_FILE,
        "venues/selector-family-call-folding.ts",
        "venues/call-tree-pool-folding.ts",
        "orderflow/orderflow-observer.ts",
      ].map((x) => `searcher/${x}`),
    );
    assert.deepEqual(files.filter((x) => banned.has(x)), []);
  });

  test("A12 | Real global boundary.ts lint catches injected trace probes in scripts/, scripts/experimental/, listener/src/", (t) => {
    const dir = makeTempDir(t);
    const cwd = join(dir, "listener");
    mkdirSync(join(dir, "scripts/experimental"), { recursive: true });
    mkdirSync(join(cwd, "src"), { recursive: true });
    symlinkSync(join(LISTENER_DIR, "node_modules"), join(cwd, "node_modules"), "dir");
    symlinkSync(join(LISTENER_DIR, "package.json"), join(cwd, "package.json"));
    for (const entry of readdirSync(join(LISTENER_DIR, "src"))) {
      if (entry === "contract-probe.ts") continue;
      symlinkSync(join(LISTENER_DIR, "src", entry), join(cwd, "src", entry));
    }
    const cases = [
      "scripts/contract-audit.mjs",
      "scripts/experimental/contract-audit.mjs",
      "listener/src/contract-probe.ts",
    ];
    for (const f of cases) {
      writeFileSync(join(dir, f), 'export const probe = (rpc) => rpc("debug_traceTransaction", []);', { flag: "wx" });
    }
    const r = spawnSync(process.execPath, ["--import", "tsx", join(SEARCHER_DIR, "test/boundary.ts")], {
      cwd,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.ifError(r.error);
    const lines = `${r.stdout}\n${r.stderr}`.split("\n");
    const absent = cases.filter((f) => !lines.some((x) => x.includes(f) && x.includes("[onchain-analysis-allowlist]")));
    assert.equal(r.status, 1);
    assert.deepEqual(absent, []);
  });

  test("A13 | Trace allowlist strictly caps AUTHORIZED_ONCHAIN_ANALYSIS_FILES and freezes FROZEN_LEGACY_TRACE_INFRA_FILES", () => {
    const ast = parseTree("test/boundary.ts");
    const readSetLiterals = (varName: string): string[] => {
      const decl = collectNodes(
        ast,
        (n) => ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === varName,
      ) as ts.VariableDeclaration[];
      assert.equal(decl.length, 1, `missing ${varName}`);
      return collectNodes(decl[0]!.initializer!, ts.isStringLiteralLike).map((n) => (n as ts.StringLiteralLike).text);
    };
    const authorized = readSetLiterals("AUTHORIZED_ONCHAIN_ANALYSIS_FILES");
    const expectedCore = [CLI_FILE, CORE_FILE, SELECTOR_FILE, "simulator/acceptance-batch-rpc.ts"].map(
      (x) => `listener/src/searcher/${x}`,
    );
    assert.ok(authorized.includes(`listener/src/searcher/${CORE_FILE}`));
    assert.deepEqual(
      authorized.filter((x) => !expectedCore.includes(x) && !x.includes("/test/")),
      [],
    );

    const frozen = readSetLiterals("FROZEN_LEGACY_TRACE_INFRA_FILES");
    assert.ok(frozen.length <= 17, `FROZEN_LEGACY_TRACE_INFRA_FILES grew to ${frozen.length} (must only shrink)`);
    for (const f of frozen) {
      assert.ok(!f.startsWith("scripts/"), `scripts/ forbidden in frozen list: ${f}`);
      assert.ok(
        !/^listener\/src\/searcher\/(?:main\.ts|production-runtime\.ts|live-run-gap-report\.ts|live-run-victim-selector\.ts|runtime\/|backrun\/|execution\/|orderflow\/|detector\/)/.test(
          f,
        ),
        `forbidden path in frozen list: ${f}`,
      );
    }
  });

  test("A14 | Ordinary triageCompetitorTx and Gap buildLiveRunGapReport converge on the same strategy-producing function", () => {
    const modules = new Map([CORE_FILE, GAP_FILE, SELECTOR_FILE, CLI_FILE].filter(hasSearcherFile).map((f) => [f, parseTree(f)]));
    const defs = new Map<string, ts.Node>();
    for (const [file, ast] of modules) {
      for (const stmt of ast.statements) {
        if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
          defs.set(`${file}#${stmt.name.text}`, stmt.body);
        } else if (ts.isVariableStatement(stmt)) {
          for (const d of stmt.declarationList.declarations) {
            if (
              ts.isIdentifier(d.name) &&
              d.initializer &&
              (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
            ) {
              defs.set(`${file}#${d.name.text}`, d.initializer.body);
            }
          }
        }
      }
    }
    const reachable = (entry: string): Set<string> => {
      const seen = new Set<string>();
      const pending = [entry];
      while (pending.length > 0) {
        const current = pending.pop()!;
        if (seen.has(current) || !defs.has(current)) continue;
        seen.add(current);
        const file = current.split("#")[0]!;
        const ast = modules.get(file)!;
        const aliases = new Map<string, string>();
        for (const stmt of ast.statements) {
          if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteralLike(stmt.moduleSpecifier)) continue;
          const named = stmt.importClause?.namedBindings;
          const dest = stmt.moduleSpecifier.text.replace(/^\.\//, "").replace(/\.js$/, ".ts");
          if (!modules.has(dest) || !named || !ts.isNamedImports(named)) continue;
          for (const item of named.elements) {
            aliases.set(item.name.text, `${dest}#${(item.propertyName ?? item.name).text}`);
          }
        }
        for (const call of collectNodes(defs.get(current)!, ts.isCallExpression) as ts.CallExpression[]) {
          const name = leafName(call.expression);
          if (aliases.has(name)) pending.push(aliases.get(name)!);
          else if (defs.has(`${file}#${name}`)) pending.push(`${file}#${name}`);
          else if (ts.isPropertyAccessExpression(call.expression)) pending.push(`${CORE_FILE}#${name}`);
        }
      }
      return seen;
    };
    const ordinary = reachable(`${CORE_FILE}#triageCompetitorTx`);
    const fromGap = reachable(`${GAP_FILE}#buildLiveRunGapReport`);
    const shared = [...ordinary].filter((id) => id.startsWith(`${CORE_FILE}#`) && fromGap.has(id));
    const classifiers = shared.filter((id) => {
      const body = defs.get(id)!;
      return (
        findProps(body, "strategyKind").length > 0 ||
        (collectNodes(body, (n) => ts.isStringLiteralLike(n) && n.text === "BLOCKSCAN").length > 0 &&
          collectNodes(body, (n) => ts.isStringLiteralLike(n) && n.text === "BACKRUN").length > 0)
      );
    });
    assert.ok(classifiers.length > 0, `no shared strategy classifier; intersection=${shared.join(", ")}`);
  });

  test("A15 | Live startup graph from main.ts has zero transitive runtime imports of offline analysis", () => {
    const seen = new Set<string>();
    const failures: string[] = [];
    const denied = new Set(
      [CLI_FILE, CORE_FILE, GAP_FILE, SELECTOR_FILE, "orderflow/orderflow-evidence.ts", "venues/call-tree-pool-folding.ts"].map((f) =>
        join(SEARCHER_DIR, f),
      ),
    );
    const srcPrefix = join(LISTENER_DIR, "src") + "/";
    const visit = (file: string, via: readonly string[]): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const path = [...via, file.slice(LISTENER_DIR.length + 1)];
      if (denied.has(file)) {
        failures.push(path.join(" -> "));
        return;
      }
      const ast = ts.createSourceFile(file, readText(file), ts.ScriptTarget.Latest, true);
      const follow = (spec: string): void => {
        if (!spec.startsWith(".")) return;
        const base = join(file, "..", spec);
        if (!base.startsWith(srcPrefix)) return;
        const resolved = [
          base.replace(/\.js$/, ".ts"),
          base.replace(/\.mjs$/, ".mts"),
          `${base}.ts`,
          join(base, "index.ts"),
        ].find((p) => /\.[cm]?[jt]s$/.test(p) && existsSync(p));
        if (resolved) visit(resolved, path);
      };
      for (const stmt of ast.statements) {
        if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
          const clause = stmt.importClause;
          const named = clause?.namedBindings;
          if (
            clause?.isTypeOnly ||
            (!clause?.name &&
              named &&
              ts.isNamedImports(named) &&
              named.elements.length > 0 &&
              named.elements.every((e) => e.isTypeOnly))
          ) {
            continue;
          }
          follow(stmt.moduleSpecifier.text);
        }
        if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && !stmt.isTypeOnly && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
          const c = stmt.exportClause;
          if (c && ts.isNamedExports(c) && c.elements.length > 0 && c.elements.every((e) => e.isTypeOnly)) continue;
          follow(stmt.moduleSpecifier.text);
        }
      }
      for (const call of collectNodes(
        ast,
        (n) =>
          ts.isCallExpression(n) &&
          (n.expression.kind === ts.SyntaxKind.ImportKeyword || leafName(n.expression) === "require"),
      ) as ts.CallExpression[]) {
        if (call.arguments[0] && ts.isStringLiteralLike(call.arguments[0])) follow(call.arguments[0].text);
      }
    };
    visit(join(SEARCHER_DIR, "main.ts"), []);
    assert.ok(seen.has(join(SEARCHER_DIR, "production-runtime.ts")));
    assert.deepEqual(failures, []);
  });

  test("A16 | Pure-Rust 11-module zero-napi, 8-module zero-serde_json::Value, line budgets, and SHARED_CAPABILITY_OWNERS pass", () => {
    const rustSrcDir = join(LISTENER_DIR, "rust-enumerator", "src");
    assert.equal(PURE_RUST_ZERO_NAPI_MODULES.length, 11);
    assert.equal(PURE_RUST_ZERO_JSON_VALUE_MODULES.length, 8);
    assert.equal(RUST_MODULE_LINE_BUDGETS["hot_pipeline.rs"], 4_000);
    assert.equal(RUST_MODULE_LINE_BUDGETS["ws_stream.rs"], 2_500);

    // Real repository scan across all 11 pure-Rust core modules + 8 zero-Value modules + line budgets.
    assert.deepEqual(pureRustCoreViolations(rustSrcDir), []);

    // Counterexamples proving every pure-Rust static gate rejects regressions.
    assert.ok(
      checkPureRustSourceText("hot_pipeline.rs", "use napi::bindgen_prelude::*;\npub fn f() {}", {
        forbidNapi: true,
      }).some((v) => v.includes("[pure-rust-core:zero-napi]")),
    );
    assert.ok(
      checkPureRustSourceText("ws_stream.rs", "#[napi]\npub struct Bad {}", {
        forbidNapi: true,
      }).some((v) => v.includes("[pure-rust-core:zero-napi]")),
    );
    assert.ok(
      checkPureRustSourceText("state_stream_codec.rs", "pub struct Bad { pub x: serde_json::Value }", {
        forbidSerdeJsonValue: true,
      }).some((v) => v.includes("[pure-rust-core:zero-json-value]")),
    );
    assert.ok(
      checkPureRustSourceText("hot_pipeline.rs", "fn a() {}\n".repeat(4_002), {
        maxLines: 4_000,
      }).some((v) => v.includes("[pure-rust-core:line-budget]")),
    );
    assert.ok(
      checkPureRustSourceText("ws_stream.rs", "fn a() {}\n".repeat(2_502), {
        maxLines: 2_500,
      }).some((v) => v.includes("[pure-rust-core:line-budget]")),
    );

    // All 5 required Wave A/B/C shared capability owners + sole template compiler registered once.
    const requiredOwners: Record<string, readonly string[]> = {
      "call-tree-folding": ["call-tree-pool-folding.ts"],
      "runtime-hop-failed-decoder": ["r2_receipt_decode.rs"],
      "r3a-seat-selector": ["closure.rs"],
      "state-stream-ws-and-hot-engine": ["state_stream_codec.rs", "ws_stream.rs", "hot_pipeline.rs"],
      "state-stream-journal": ["state_stream_journal.rs"],
      "backrun-route-template-compiler": ["backrun-route-compiler.ts"],
    };
    for (const [id, ownerNeedles] of Object.entries(requiredOwners)) {
      const matches = SHARED_CAPABILITY_OWNERS.filter((c) => c.id === id);
      assert.equal(matches.length, 1, `SHARED_CAPABILITY_OWNERS must register ${id} exactly once`);
      const entry = matches[0]!;
      for (const needle of ownerNeedles) {
        assert.ok(entry.owner.includes(needle), `${id} owner (${entry.owner}) missing ${needle}`);
      }
      assert.ok(entry.patterns.length > 0 || Boolean(entry.requires), `${id} must declare patterns or requires`);
    }

    // Scan every real non-test source file under listener/src/.
    const walkListenerSrc = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        if (e.name === "node_modules" || e.name === "dist" || e.name === "target") return [];
        const p = join(dir, e.name);
        return e.isDirectory()
          ? walkListenerSrc(p)
          : e.isFile() && /\.(?:ts|mts|mjs|js)$/.test(e.name)
            ? [p]
            : [];
      });
    const allListenerFiles = walkListenerSrc(join(LISTENER_DIR, "src")).map((abs) => ({
      relFromRepo: relative(REPO_ROOT, abs).replaceAll("\\", "/"),
      text: readText(abs),
    }));
    assert.deepEqual(sharedCapabilityOwnerViolations(allListenerFiles), []);

    // Counterexamples proving every owner gate catches hand-rolled TS regressions.
    const checkCounterexample = (relFromRepo: string, text: string, capId: string): void => {
      const hits = sharedCapabilityOwnerViolations([{ relFromRepo, text }]);
      assert.ok(
        hits.some((h) => h.includes(`[shared-capability-owner:${capId}]`)),
        `expected ${capId} gate to reject ${relFromRepo}, got: ${hits.join("; ")}`,
      );
    };
    checkCounterexample(
      "listener/src/searcher/simulator/direct-revert-hop.ts",
      'const iface = new Interface(["error RuntimeHopFailed(uint256)"]); export const d = (x: string) => iface.parseError(x);',
      "runtime-hop-failed-decoder",
    );
    checkCounterexample(
      "listener/src/searcher/simulator/custom-decoder.ts",
      'export const f = (b: Uint8Array) => b.toString().includes("0x219f5d17") ? b.subarray(4) : b;',
      "runtime-hop-failed-decoder",
    );
    checkCounterexample(
      "listener/src/searcher/backrun/custom-seats.ts",
      "export function pick(xs: any[]) { const protectedShort: any[] = []; for (const x of xs) { protectedShort.push(x); } return protectedShort; }",
      "r3a-seat-selector",
    );
    checkCounterexample(
      "listener/src/searcher/runtime/reintroduced.ts",
      "export class LatestWinsStateStreamRunner {}",
      "state-stream-ws-and-hot-engine",
    );
    checkCounterexample(
      "listener/src/searcher/runtime/reintroduced-selfheal.ts",
      "export class RuntimeSingleLegSelfHealController {}",
      "state-stream-ws-and-hot-engine",
    );
    checkCounterexample(
      "listener/src/searcher/backrun/reintroduced-mock.ts",
      "export function mockDrainLoop() {}",
      "state-stream-ws-and-hot-engine",
    );
    checkCounterexample(
      "listener/src/searcher/runtime/reintroduced-switch.ts",
      'export const stateStreamHotMode = "shadow";',
      "state-stream-ws-and-hot-engine",
    );
    checkCounterexample(
      "listener/src/searcher/runtime/reintroduced-rfq.ts",
      'export const rec = { type: "dynamic_rfq_executions" };',
      "state-stream-ws-and-hot-engine",
    );
    checkCounterexample(
      "listener/src/searcher/runtime/reintroduced-journal.ts",
      'import { appendFileSync } from "node:fs"; export const w = (s: string) => appendFileSync("state-stream-frames.jsonl", s);',
      "state-stream-journal",
    );
    checkCounterexample(
      "listener/src/searcher/runtime/reintroduced-recorder.ts",
      'export class LiveStateStreamFrameRecorder {}',
      "state-stream-journal",
    );
    checkCounterexample(
      "listener/src/searcher/runtime/reintroduced-compiler.ts",
      "export function compileCycleTemplateOnly() { return null; }",
      "backrun-route-template-compiler",
    );

    // Zero .parseError( in simulator/revert-hop.ts (routed to Rust decoder).
    const revertHopSrc = readSearcherCode("simulator/revert-hop.ts");
    assert.equal(revertHopSrc.includes(".parseError("), false, "simulator/revert-hop.ts must not call .parseError(");
  });

  test("A17 | Wave C single-line teardown locked in production searcher/ and builder-state-stream-trigger L496 stays green", () => {
    const walkProdSearcher = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        if (["node_modules", "dist", "target", "test", "tests", "fixtures"].includes(e.name)) return [];
        const p = join(dir, e.name);
        return e.isDirectory()
          ? walkProdSearcher(p)
          : e.isFile() && /\.(?:ts|mts|mjs|js)$/.test(e.name) && !e.name.includes(".test.")
            ? [p]
            : [];
      });
    const prodFiles = walkProdSearcher(SEARCHER_DIR).map((abs) => ({
      relFromRepo: relative(REPO_ROOT, abs).replaceAll("\\", "/"),
      text: readText(abs),
    }));
    assert.deepEqual(singleLineTeardownViolations(prodFiles), []);

    // Counterexamples for pure facade & single-line teardown
    assert.ok(
      builderStateStreamSourceFacadeViolations(
        "listener/src/searcher/orderflow/builder-state-stream-source.ts",
        "export function deriveStreamName(url: string) { return url; }",
      ).some((v) => v.includes("[single-line-teardown:facade]")),
    );
    assert.ok(
      singleLineTeardownViolations([
        {
          relFromRepo: "listener/src/searcher/orderflow/builder-state-stream-source.ts",
          text: "export class BuilderStateStreamSource {}",
        },
      ]).length > 0,
    );
    assert.ok(
      singleLineTeardownViolations([
        {
          relFromRepo: "listener/src/searcher/runtime/backrun-victim-runtime.ts",
          text: "export class PropAmmBlockQuoteCache {}",
        },
      ]).length > 0,
    );

    // execution-boundary.ts:L496 invariant: builder-state-stream-trigger.ts retains backrunSigningState,
    // recordStateStreamAddress, and recordHeadObserved.
    const triggerSrc = readSearcherCode("runtime/builder-state-stream-trigger.ts");
    assert.deepEqual(
      executionBoundaryViolations("src/searcher/runtime/builder-state-stream-trigger.ts", triggerSrc),
      [],
    );
  });
});

// ============================================================================
// Group 2: Live Single-Sink Observer & FlightRecorder (L01–L10)
// ============================================================================
describe("Live Unified Observer & FlightRecorder (L01-L10)", () => {
  async function observeScenario(
    t: test.TestContext,
    scenario: "tx_filtered_drop" | "tx_admitted" | "no_head" | "queue_full",
  ) {
    const dir = makeTempDir(t);
    const journalDir = join(dir, "journal");
    mkdirSync(journalDir);
    const j = new ObservedOrderflowJournal({ directory: journalDir, retainBlocks: 256, gcGraceMs: 600_000 });
    let raw: ReturnType<typeof readFlightRecorderDir>;
    try {
      raw = await runNativeRecorder(dir, (r) => {
        const sink = createOrderflowObserver({
          flightRecorder: r,
          orderflowJournal: j,
          getCurrentHeadBlock: () => (scenario === "no_head" ? 0 : 199),
        });
        for (const [i, source] of CHANNELS.entries()) {
          const txHash = hashByte(i + 1);
          if (scenario === "no_head" || scenario === "queue_full") {
            sink.recordPreQueueDrop({
              source,
              txHash,
              reason: scenario,
              receivedAtMs: NOW_MS + i,
              targetBlock: scenario === "no_head" ? 0 : 200,
            });
          } else {
            sink.onOrderflowObserved({
              source,
              txHash,
              seenAtMs: NOW_MS + i,
              kind: scenario,
              dropReason: scenario === "tx_admitted" ? "none" : "unmatched_address",
            });
          }
        }
      });
    } finally {
      await j.close();
    }
    const records = readdirSync(journalDir)
      .filter((x) => x.endsWith(".bin"))
      .flatMap((f) => decodeOrderflowBuffer(readFileSync(join(journalDir, f))));
    const index = readLiveRunFlightRecorder(dir);
    return { records, raw, index, lookup: (h: string) => lookupFlightRecorderTrace(index, h) };
  }

  for (const [id, kind, stage, stall] of [
    ["L01", "tx_filtered_drop", "S1_ADMIT", "DROP_ADMIT_UNMATCHED_TO"],
    ["L02", "no_head", "S0_INGRESS", "DROP_NO_HEAD"],
    ["L03", "queue_full", "S2_QUEUE", "DROP_QUEUE_FULL"],
  ] as const) {
    test(`${id} | 4-channel ${kind} matches native events & SQLite with zero payload`, async (t) => {
      const { records, raw, index, lookup } = await observeScenario(t, kind);
      assert.ok(index.available);
      assert.equal(raw.filter((e) => e.stallCode === STALL_CODE[stall]).length, CHANNELS.length);
      for (const [i, source] of CHANNELS.entries()) {
        const h = hashByte(i + 1);
        const matches = raw.filter((e) => e.sourceName === source && e.stallCode === STALL_CODE[stall]);
        assert.equal(matches.length, 1);
        const [row] = matches;
        assert.equal(row!.stageId, STAGE_ID[stage]);
        assert.equal(row!.payloadRaw.length, 0);
        assert.equal(row!.victimKeyPrefixHex, h.slice(0, 42));
        const trace = lookup(h);
        assert.ok(trace);
        assert.equal(trace.source, source);
        assert.equal(trace.targetBlock, kind === "no_head" ? 0 : 200);
        assert.equal(trace.stallCode, STALL_CODE[stall]);
        assert.equal(trace.submitted, false);
        if (kind === "tx_filtered_drop") {
          const jRecs = records.filter((e: any) => e.hash === h && e.source === source && e.kind === kind);
          assert.equal(jRecs.length, 1);
          assert.equal((jRecs[0] as any).headBlock + 1, trace.targetBlock);
          assert.equal((jRecs[0] as any).dropReason, "unmatched_address");
        }
      }
    });
  }

  test("L04 | Admission records correlatable zero-payload fact in Recorder/SQLite immediately", async (t) => {
    const { records, raw, index, lookup } = await observeScenario(t, "tx_admitted");
    const admitted = records.filter((r: any) => r.kind === "tx_admitted");
    assert.equal(admitted.length, 4);
    for (const [i, source] of CHANNELS.entries()) {
      const h = hashByte(i + 1);
      const jRec = admitted.find((x: any) => x.hash === h && x.source === source) as any;
      assert.ok(jRec);
      const matching = raw.filter(
        (e) =>
          e.sourceName === source &&
          e.victimKeyPrefixHex === h.slice(0, 42) &&
          e.targetBlock === jRec.headBlock + 1 &&
          e.stallCode === STALL_CODE.OK &&
          e.payloadRaw.length === 0,
      );
      assert.equal(matching.length, 1);
      assert.equal(lookup(h)?.source, source);
    }
    assert.ok(index.available);
  });

  test("L05 | Journal works independently when FlightRecorder is disabled", () => {
    const writes: Array<[number, string, string]> = [];
    const sink = createOrderflowObserver({
      getCurrentHeadBlock: () => 199,
      orderflowJournal: { recordTxEvent: (block, ev) => writes.push([block, ev.source, ev.kind]) },
    });
    for (const [i, source] of CHANNELS.entries()) {
      sink.onOrderflowObserved({ kind: "tx_admitted", txHash: hashByte(i + 1), source, seenAtMs: NOW_MS });
      sink.recordPreQueueDrop({ reason: "queue_full", source, txHash: hashByte(i + 1), receivedAtMs: NOW_MS });
    }
    assert.deepEqual(
      writes.filter((w) => w[2] === "tx_admitted"),
      CHANNELS.map((s) => [199, s, "tx_admitted"]),
    );
  });

  test("L06 | Legacy run fallback honors bundled, seen, and includeFilteredDrops while excluding metadata", async (t) => {
    const blocks = [makeBlock(), makeBlock({ number: 201 })];
    const files = await writeRunArtifacts(makeTempDir(t), blocks, {
      submissions: [makeSubmission(hashByte(11))],
      observations: [
        { kind: "block_window_sealed", sealReason: "head_advanced", headBlock: 199, hash: hashByte(22), seenAtMs: NOW_MS },
        makeOrderflowEvent(hashByte(11)),
        makeOrderflowEvent(hashByte(12), 200, "servo"),
        makeOrderflowEvent(hashByte(12), 200, "mev-share"),
        makeOrderflowEvent(hashByte(13), 200, "public-mempool", true),
      ],
    });
    for (const [mode, include, ids] of [
      ["bundled", false, [11]],
      ["seen", false, [11, 12]],
      ["seen", true, [11, 12, 13]],
    ] as const) {
      const loaded = loadLiveRunVictimGroups({
        spec: files.run,
        orderflowJournalDir: files.journal,
        victimMode: mode,
        includeFilteredDrops: include,
        fromBlock: 200,
        toBlock: 201,
      });
      assert.equal(loaded.stats.sourceMode, "legacy-run-artifacts");
      assert.deepEqual(
        loaded.groups.map((x) => x.victimTxHash).sort(),
        ids.map(hashByte).sort(),
      );
    }
  });

  test("L07 | New run restores all 4 channels purely from FlightRecorder SQLite", async (t) => {
    const files = await writeRunArtifacts(makeTempDir(t), [makeBlock()]);
    await runNativeRecorder(files.run, (r) => {
      CHANNELS.forEach((source, i) => {
        const h = hashByte(81 + i);
        r.recordVictimEvaluation({
          source,
          txHash: h,
          receivedAtMs: NOW_MS,
          queuedAtMs: NOW_MS + 1,
          evalStartedAtMs: NOW_MS + 2,
          report: {
            victimTxHash: h,
            outcome: "no_impacted_pools",
            targetBlock: 200,
            timingsMs: { total: 12, round1: 11 },
          } as any,
        });
      });
    });
    const index = readLiveRunFlightRecorder(files.run);
    const loaded = loadLiveRunVictimGroups({
      spec: files.run,
      orderflowJournalDir: files.journal,
      victimMode: "seen",
      fromBlock: 200,
      toBlock: 200,
    });
    assert.equal(loaded.stats.sourceMode, "flight-recorder");
    assert.deepEqual(
      loaded.groups.map((g) => g.victimTxHash).sort(),
      CHANNELS.map((_, i) => hashByte(81 + i)).sort(),
    );
    CHANNELS.forEach((source, i) => {
      const x = lookupFlightRecorderTrace(index, hashByte(81 + i));
      assert.equal(x?.source, source);
      assert.equal(x?.targetBlock, 200);
      assert.equal(x?.submitted, false);
    });
  });

  test("L08 | State-Stream pricedAddresses deduplicates per (stream, block) and restores from SQLite", async (t) => {
    const dir = makeTempDir(t);
    const quoteA = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
    const oracleSlot = "0x" + "11".repeat(32);
    await runNativeRecorder(dir, (r) => {
      const rt = createNativeStateStreamRuntime(
        {
          runId: "arch-l08",
          chainId: 1,
          enableNetwork: false,
          streams: [
            {
              streamName: "bombora",
              wsUrl: "wss://127.0.0.1:1/bombora",
              wsHeaders: {},
              feeRecipientSpec: { kind: "default_coinbase" },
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
          reconnectBaseMs: 500,
          reconnectMaxMs: 5_000,
          handshakeTimeoutMs: 5_000,
          ttlSweepIntervalMs: 500,
          protectedAddresses: [],
        },
        { flightRecorder: r },
      );
      try {
        for (const streamName of ["bombora", "titan-eu"]) {
          const push = (seq: number, targetBlock: number, pricedAddresses: string[]) =>
            rt.ingestFramePayload(
              streamName,
              JSON.stringify({
                venues: [
                  {
                    maker: "Tempest",
                    quoteAddress: quoteA,
                    blockNumber: targetBlock,
                    slot: 1000 + targetBlock,
                    timestamp: (NOW_MS + seq) * 1_000_000,
                    pricedAddresses,
                    stateOverride: {
                      [POOL1]: { stateDiff: { [oracleSlot]: "0x" + seq.toString(16).padStart(64, "0") } },
                    },
                  },
                ],
              }),
              NOW_MS + seq,
            );
          push(1, 200, [POOL1]);
          push(2, 200, [POOL1, POOL2]);
          push(3, 201, [POOL1]);
        }
      } finally {
        rt.stop();
      }
    });
    const index = readLiveRunFlightRecorder(dir);
    assert.deepEqual([...(index.stateStreamPricedAddressesByBlock.get(200) ?? [])].sort(), [POOL1, POOL2]);
    assert.deepEqual([...(index.stateStreamPricedAddressesByBlock.get(201) ?? [])], [POOL1]);
  });

  test("L09 | Valid-head queue_full is traceable per tx in BOTH FlightRecorder and Journal", async (t) => {
    const { records, lookup } = await observeScenario(t, "queue_full");
    for (const [i, source] of CHANNELS.entries()) {
      const h = hashByte(i + 1);
      const trace = lookup(h);
      const matches = records.filter(
        (e: any) =>
          (e.hash ?? e.txHash) === h &&
          e.source === source &&
          (e.targetBlock ?? e.headBlock + 1) === trace?.targetBlock &&
          ["queue_dropped", "queue_full"].includes(e.dropReason ?? e.reason),
      );
      assert.equal(matches.length, 1, `missing queue_full Journal record for ${source}`);
    }
  });

  test("L10 | no_head is recorded 100% in FlightRecorder (targetBlock=0) without fabricating positive-head Journal segments", async (t) => {
    const { records, lookup } = await observeScenario(t, "no_head");
    for (const [i, source] of CHANNELS.entries()) {
      const h = hashByte(i + 1);
      const trace = lookup(h);
      assert.ok(trace, `FlightRecorder must capture no_head for ${source}`);
      assert.equal(trace.source, source);
      assert.equal(trace.targetBlock, 0);
      assert.equal(trace.stallCode, STALL_CODE.DROP_NO_HEAD);
    }
    // Positive-head journal contract: never fabricate a positive block number or write segment-0.bin on no_head.
    assert.equal(records.length, 0);
  });
});

// ============================================================================
// Group 3: Selector JSON & Declarative Call Folding (S01–S06)
// ============================================================================
describe("Selector JSON & Declarative Call Folding (S01-S06)", () => {
  const familyDir = (id: string) => join(SEARCHER_DIR, `venues/selector-native/selector-${id}-family`);

  test("S01 | Schema and compiler reject zero address, short prefix, malformed selector, and >64 lists", () => {
    const makeList = (n: number) => Array.from({ length: n }, (_, i) => (i + 1).toString(16));
    const addresses = (n: number) => makeList(n).map((x) => "0x" + x.padStart(40, "0"));
    const selectors = (n: number) => makeList(n).map((x) => "0x" + x.padStart(8, "0"));
    const valid = { wrapperTargets: addresses(64), internalSubSelectors: selectors(64) };
    assert.doesNotThrow(() => compileTouchedSource({ format: "selector-touched/v1", selector: "0xe24f0884", ...valid }));
    assert.doesNotThrow(() => validateSelectorTouchedScopes({ format: "selector-touched/v1", ...valid }));

    for (const [key, value] of [
      ["wrapperTargets", [addrByte("00")]],
      ["wrapperTargets", ["0x12345678"]],
      ["wrapperTargets", addresses(65)],
      ["internalSubSelectors", ["0xabcdefgg"]],
      ["internalSubSelectors", ["0x1234"]],
      ["internalSubSelectors", selectors(65)],
    ] as const) {
      assert.throws(() => validateSelectorTouchedScopes({ format: "selector-touched/v1", [key]: value }));
      assert.throws(() =>
        compileTouchedSource({ format: "selector-touched/v1", selector: "0xe24f0884", [key]: value }),
      );
    }
  });

  for (const [id, sel, sub] of [
    ["S02", "9908fc8b", "0x7c6c84af"],
    ["S03", "e24f0884", "0x171755b1"],
  ] as const) {
    test(`${id} | ${sel} touched.json -> selector-${sel}.json -> strict folding loader parity`, async () => {
      const touched = readJson(join(familyDir(sel), "touched.json"));
      const compiled = readJson(join(familyDir(sel), `selector-${sel}.json`));
      const policy = await loadProductionFamilyCallFoldingPolicy();
      const fresh = compileTouchedSource(touched, { selector: `0x${sel}` });
      for (const key of ["wrapperTargets", "internalSubSelectors"] as const) {
        assert.deepEqual(compiled.touchedScopes[key], (fresh.touchedScopes as any)[key]);
      }
      assert.ok(compiled.touchedScopes.wrapperTargets.length >= 2);
      assert.ok(compiled.touchedScopes.internalSubSelectors.includes(sub));
      for (const w of compiled.touchedScopes.wrapperTargets) {
        assert.ok(policy.wrapperTargets.has(w));
        assert.ok(policy.wrapperTargetsByAddress.get(w)?.has(`0x${sel}`));
      }
      for (const s of compiled.touchedScopes.internalSubSelectors) {
        assert.ok(policy.internalSubSelectorsByFamily.get(`0x${sel}`)?.has(s));
      }
      if (sel === "9908fc8b") {
        const edge = readJson(join(familyDir(sel), "edge-discovery.json"));
        for (const w of edge.source.call.forbidTargets) {
          assert.ok(compiled.touchedScopes.wrapperTargets.includes(w));
        }
      } else {
        assert.ok(compiled.oracleTouch.probes.some((p: any) => p.rootCalls?.length && p.childCalls?.length));
      }
    });
  }

  test("S04 | Dynamic family policy folds matching internal subcall while preserving other families and reentrant callbacks", () => {
    const sel = "0x87654321";
    const sub = "0x12345678";
    const bot = addrByte("1f");
    const policy = buildFamilyCallFoldingPolicy([
      { definition: { selector: sel, domain: "swap", touchedScopes: { format: "selector-touched/v1", internalSubSelectors: [sub] } } },
    ] as any);
    const leg = (callPath: string, selector: string) =>
      ({ callPath, source: "unknown", selectorLiveStatus: "UNADAPTED", selector }) as any;
    const outer = leg("0", sel);
    const inner = leg("0,0,1", sub);
    const run = (o: any, frames: any[], p: any) =>
      filterSubsumedNestedConversionEdges([o, inner], frames, new Set([bot]), p);
    assert.deepEqual(run(outer, [], policy), [outer]);
    assert.equal(run(outer, [], undefined).length, 2);
    assert.equal(run(leg("0", "0x87654322"), [], policy).length, 2);
    assert.equal(run(outer, [{ path: "0,0", target: bot, ok: true }], policy).length, 2);
  });

  test("S05 | Exact 20-byte wrapper matching folds subcall into quarantined pool while keeping callback pool uncovered", async () => {
    const p = await loadProductionFamilyCallFoldingPolicy();
    const wrapper: string = readJson(join(familyDir("e24f0884"), "touched.json")).wrapperTargets[0];
    const twin = wrapper.slice(0, 10) + "99".repeat(16);
    assert.equal(isDeclaredWrapperOrStatelessRouter(twin, p), false);
    assert.equal(isDeclaredWrapperOrStatelessRouter(wrapper, p), true);
    const bot = addrByte("bb");
    const sender = addrByte("cc");
    const helper = addrByte("66");
    const call = (from: string, to: string, input: string, calls: any[] = []) => ({ type: "CALL", from, to, input, calls });
    const result = classifyWinnerPools({
      poolAddresses: [wrapper, POOL1, helper, POOL2],
      foldingPolicy: p,
      actors: new Set([bot, sender]),
      catalogPoolStatus: new Map([[POOL1, { address: POOL1, quarantined: true, selectors: ["0xe24f0884"] }]]),
      callTrace: call(sender, bot, "0xabcdef01", [
        call(bot, wrapper, "0x45678901", [
          call(wrapper, POOL1, "0xe24f0884", [
            call(POOL1, helper, "0x171755b1"),
            call(POOL1, bot, "0xfa461e33", [call(bot, POOL2, "0xabcdef01")]),
          ]),
        ]),
      ]),
    });
    assert.deepEqual(result.map((r) => r.address).sort(), [POOL1, POOL2]);
    assert.equal(result.find((r) => r.address === POOL1)?.status, "quarantined");
    assert.equal(result.find((r) => r.address === POOL2)?.status, "uncovered");
  });

  test("S06 | Same catalogPoolStatus produces consistent quarantined status in both ordinary triage and Gap", async (t) => {
    const b = makeBlock({ quarantine: true });
    const files = await writeRunArtifacts(makeTempDir(t), [b]);
    const policy = await loadProductionFamilyCallFoldingPolicy();
    const rec = await runTriage(b, { catalogPoolStatus: b.catalog, foldingPolicy: policy });
    const opp = findOppByBlock(await runGap([b], files, { foldingPolicy: policy }), b);
    assert.equal(opp.pools.find((x: any) => x.address === POOL2)?.status, "quarantined");
    const states = new Map<string, string>();
    for (const p of rec.winnerPools ?? []) {
      states.set(p.address, p.status);
    }
    assert.equal(states.get(POOL2), "quarantined");
    assert.equal(states.get(POOL1), "active");
  });
});

// ============================================================================
// Group 4: Unified Engine Classification, Attribution & Dedup (E01–E18)
// ============================================================================
describe("Unified Engine Classification, Attribution & Dedup (E01-E18)", () => {
  const BASELINE = 2_000_000_000_000_000n;

  test("E01 | Adding State-Stream push frame NEVER flips block-top BLOCKSCAN to BACKRUN", async (t) => {
    const b = makeBlock();
    const dir = makeTempDir(t);
    const rec = await runTriage(b);
    assert.equal(rec.legs.length, 2);
    assert.equal(rec.cycleClosed, true);
    assert.equal(rec.strategyKind, "BLOCKSCAN");
    assert.equal(BigInt(rec.topEthWethGrossWei!), b.gross);
    for (const frames of [[], [200]]) {
      const files = await writeRunArtifacts(dir, [b], { frames });
      const opp = findOppByBlock(await runGap([b], files), b);
      assert.equal(opp.isStrictClosedLoopAtomic, true);
      assert.equal(opp.strategyKind, rec.strategyKind);
      assert.deepEqual(opp.backrunTriggerSources, []);
    }
  });

  for (const [id, label, top, actual, expected] of [
    ["E02", "exact +10%", BASELINE, (BASELINE * 11n) / 10n, "BLOCKSCAN"],
    ["E03", "+10% + 1 wei", BASELINE, (BASELINE * 11n) / 10n + 1n, "BACKRUN"],
    ["E04", "block-top revert", null, BASELINE, "BACKRUN"],
    ["E05", "block-top zero gross", 0n, BASELINE, "BACKRUN"],
  ] as const) {
    test(`${id} | Ordinary triage and Gap share exact Replay-Gross-10% threshold (${label})`, async (t) => {
      const b = makeBlock({ predecessors: 1, top, gross: actual });
      const files = await writeRunArtifacts(makeTempDir(t), [b], { observations: [makeOrderflowEvent(b.victims[0]!)] });
      const rec = await runTriage(b);
      assert.equal(rec.cycleClosed, true);
      assert.equal(BigInt(rec.ethWethGrossWei), actual);
      if (top !== null) assert.equal(BigInt(rec.topEthWethGrossWei!), top);
      assert.equal(rec.strategyKind, expected);
      const opp = findOppByBlock(await runGap([b], files), b);
      assert.equal(opp.strategyKind, expected);
      if (expected === "BACKRUN") assert.ok(opp.backrunTriggerSources.includes("public-mempool"));
      else assert.deepEqual(opp.backrunTriggerSources, []);
    });
  }

  test("E06 | Unrelated admission drop in same block cannot pollute another opportunity's Gap verdict", async (t) => {
    const b = makeBlock();
    const files = await writeRunArtifacts(makeTempDir(t), [b]);
    const before = findOppByBlock(await runGap([b], files), b);
    assert.notEqual(before.gapVerdict, "LOSS_FILTERED_OR_TIMEOUT");
    await runNativeRecorder(files.run, (r) =>
      r.recordAdmissionDrop({
        txHash: hashByte(71),
        source: "public-mempool",
        targetBlock: 200,
        reason: "unmatched_address",
        receivedAtMs: NOW_MS,
      }),
    );
    const after = await runGap([b], files);
    assert.equal(after.sourceMode, "flight-recorder");
    assert.equal(findOppByBlock(after, b).gapVerdict, before.gapVerdict);
  });

  test("E07 | Multiple submissions matching one winner count on-chain builder payment exactly once", async (t) => {
    const b = makeBlock({ predecessors: 2, top: null, tip: 123n, bribe: 700_000_000_000n });
    const files = await writeRunArtifacts(makeTempDir(t), [b], {
      submissions: b.victims.map((h) => makeSubmission(h)),
    });
    const report = await runGap([b], files);
    const row = findOppByBlock(report, b);
    assert.equal(BigInt(row.coinbaseTransferWei), 700_000_000_000n);
    assert.equal(BigInt(row.priorityFeePaidWei), 123n * 262_144n);
    assert.equal(BigInt(row.totalBuilderPaymentWei), b.payment);
    assert.equal(report.summary.totalOnChainAtomicArbs, 1);
    assert.equal(BigInt(report.summary.totalPaymentWei), b.payment);
    assert.equal(BigInt(report.summary.totalMissedPaymentWei), b.payment);
  });

  test("E08 | Atomic winner linked to multiple submissions is never mislabeled COMPETITION_LOST_NON_ATOMIC", async (t) => {
    const b = makeBlock({ predecessors: 2, top: null });
    const files = await writeRunArtifacts(makeTempDir(t), [b], {
      submissions: b.victims.map((h) => makeSubmission(h)),
    });
    const r = await runGap([b], files);
    findOppByBlock(r, b);
    assert.equal(
      r.opportunities.filter((o) => o.isStrictClosedLoopAtomic === true && o.gapVerdict === "COMPETITION_LOST_NON_ATOMIC")
        .length,
      0,
    );
  });

  test("E09 | One-way swap excluded from atomic sample, retained as COMPETITION_LOST_NON_ATOMIC when submitted", async (t) => {
    const b = makeBlock({ predecessors: 1, oneWay: true });
    const root = makeTempDir(t);
    const bare = await writeRunArtifacts(root, [b]);
    assert.equal((await runGap([b], bare)).summary.totalOnChainAtomicArbs, 0);
    const files = await writeRunArtifacts(root, [b], { submissions: [makeSubmission(b.victims[0]!)] });
    const opp = findOppByBlock(await runGap([b], files), b);
    assert.equal(opp.isStrictClosedLoopAtomic, false);
    assert.equal(opp.strategyKind, "EXCLUDED");
    assert.equal(opp.gapVerdict, "COMPETITION_LOST_NON_ATOMIC");
  });

  test("E10 | Ordinary explicit triageCompetitorTx excludes one-way spot swap as EXCLUDED", async () => {
    const rec = await runTriage(makeBlock({ oneWay: true }));
    assert.equal(rec.cycleClosed, false);
    assert.equal(rec.strategyKind, "EXCLUDED");
    assert.equal(rec.replayTargetBlock, null);
  });

  test("E11 | Composite backrunTriggerSources preserve exact total payment without double-counting", async (t) => {
    const b = makeBlock({ predecessors: 1, top: null });
    const files = await writeRunArtifacts(makeTempDir(t), [b], {
      frames: [200],
      observations: [makeOrderflowEvent(b.victims[0]!, 200, "mev-blocker")],
    });
    const report = await runGap([b], files, {
      strategyKinds: ["BACKRUN"],
      backrunSources: ["mev-blocker", "state-stream"],
    });
    assert.equal(report.opportunities.length, 1);
    const row = findOppByBlock(report, b);
    assert.deepEqual([...row.backrunTriggerSources].sort(), ["mev-blocker", "state-stream"]);
    assert.equal(report.byBackrunSource["mev-blocker"].count, 1);
    assert.equal(report.byBackrunSource["state-stream"].count, 1);
    assert.equal(BigInt(report.summary.totalPaymentWei), b.payment);
    assert.equal((await runGap([b], files, { backrunSources: ["servo"] })).opportunities.length, 0);
  });

  test("E12 | Quarantined vs uncovered verdicts separate cleanly and Diff deltas preserve sign and magnitude", async (t) => {
    const b = makeBlock({ quarantine: true, tip: 1_000_000_000n });
    const dir = makeTempDir(t);
    const files = await writeRunArtifacts(dir, [b]);
    const prevFiles = await writeRunArtifacts(dir, [b], { id: "prev" });
    const curr = await runGap([b], files);
    const prev = await runGap([b], prevFiles, {
      catalogPoolStatus: new Map([...b.catalog].filter(([p]) => p !== POOL2)),
    });
    assert.equal(findOppByBlock(curr, b).gapVerdict, "LOSS_QUARANTINED_POOL");
    assert.equal(findOppByBlock(prev, b).gapVerdict, "LOSS_UNCOVERED_POOL");
    const diff = diffLiveRunGapReports(curr, prev);
    for (const [v, sign] of [
      ["LOSS_QUARANTINED_POOL", 1],
      ["LOSS_UNCOVERED_POOL", -1],
    ] as const) {
      assert.equal(diff.byGapVerdictDelta[v].deltaCount, sign);
      assert.equal(diff.byGapVerdictDelta[v].deltaUeth, sign * Number((Number(b.payment) / 1e12).toFixed(2)));
    }
  });

  test("E13 | computeAtomicWinRate excludes NO_BACKRUNNER_OBSERVED and COMPETITION_LOST_NON_ATOMIC from denominator", () => {
    const v = computeAtomicWinRate({
      submitted: 10,
      WE_WON: 3,
      NO_BACKRUNNER_OBSERVED: 2,
      COMPETITION_LOST_NON_ATOMIC: 2,
    });
    assert.equal(v.denominator, 6);
    assert.equal(v.winRatePct, 50);
    const z = computeAtomicWinRate({ submitted: 1, WE_WON: 0, NO_BACKRUNNER_OBSERVED: 1 });
    assert.equal(z.denominator, 0);
    assert.equal(z.winRatePct, 0);
  });

  test("E14 | Prewarmed blockCache issues zero per-tx receipt or block RPC fetches", async (t) => {
    const b = makeBlock();
    const m = rpcFor([b]);
    const files = await writeRunArtifacts(makeTempDir(t), [b]);
    const r = await runGap([b], files, { blockCache: m.cache, rpcCall: m.rpc });
    findOppByBlock(r, b);
    assert.deepEqual(m.unknown, []);
    assert.deepEqual(
      m.log.filter((s) => ["eth_getBlockReceipts", "eth_getTransactionReceipt", "eth_getBlockByNumber"].includes(s)),
      [],
    );
  });

  test("E15 | Stage 3 replay anchors use N-2 for BLOCKSCAN and N-1 for BACKRUN with causal victim preserved", async () => {
    const top = await runTriage(makeBlock());
    const b = makeBlock({ predecessors: 1, top: null });
    const rear = await runTriage(b);
    assert.equal(stage3ReplayTarget(top).anchorBlock, 198);
    const tgt = stage3ReplayTarget(rear);
    assert.equal(tgt.anchorBlock, 199);
    assert.ok(
      tgt.backrunVictimTx === b.victims[0] || tgt.prefixThroughIndex === 0 || tgt.prefixTxIndices?.includes(0),
    );
  });

  test("E16 | Flipping only block-top sim outcome toggles BOTH ordinary triage and Gap identically", async (t) => {
    const base = makeTempDir(t);
    const observed: Array<[string, string]> = [];
    for (const top of [BASELINE, null]) {
      const b = makeBlock({ predecessors: 1, top, gross: BASELINE });
      const files = await writeRunArtifacts(base, [b], { observations: [makeOrderflowEvent(b.victims[0]!)] });
      const m = rpcFor([b]);
      const r = await runGap([b], files, { rpcCall: m.rpc });
      observed.push([(await runTriage(b)).strategyKind, findOppByBlock(r, b).strategyKind]);
      assert.deepEqual(m.unknown, []);
    }
    assert.deepEqual(observed, [
      ["BLOCKSCAN", "BLOCKSCAN"],
      ["BACKRUN", "BACKRUN"],
    ]);
  });

  test("E17 | Block-bribed-atomic requires positive priority fee or internal coinbase transfer", async (t) => {
    const base = makeTempDir(t);
    for (const [tip, bribe, expected] of [
      [0n, 0n, 0],
      [1n, 0n, 1],
      [0n, 100_000_000_000n, 1],
    ] as const) {
      const b = makeBlock({ tip, bribe });
      const r = await runGap([b], await writeRunArtifacts(base, [b]));
      assert.equal(r.opportunities.length, expected);
      if (expected > 0) assert.equal(BigInt(findOppByBlock(r, b).totalBuilderPaymentWei), b.payment);
    }
  });

  test("E18 | Explicit filterTxHashes simulates block-top ONLY for the selected transaction", async (t) => {
    const blocks = [200, 201, 202].map((number) => makeBlock({ number, predecessors: 1, top: BASELINE }));
    const files = await writeRunArtifacts(makeTempDir(t), blocks);
    const mock = rpcFor(blocks);
    const simulated = new Set<number>();
    const report = await runGap(blocks, files, {
      filterTxHashes: [blocks[1]!.arbHash],
      rpcCall: async (method: string, params: any[]) => {
        if (method === "eth_simulateV1") {
          for (const batch of params[0].blockStateCalls) {
            simulated.add(Number(batch.blockOverrides?.number ?? Number(params[1]) + 1));
          }
        }
        return mock.rpc(method, params);
      },
    });
    assert.deepEqual(mock.unknown, []);
    assert.deepEqual(
      report.opportunities.filter((r) => r.txHash).map((r) => r.txHash),
      [blocks[1]!.arbHash],
    );
    assert.deepEqual([...simulated], [201]);
    assert.equal(findOppByBlock(report, blocks[1]!).strategyKind, "BLOCKSCAN");
  });
});

// ============================================================================
// Group 5: Unified CLI TargetTxSelector & Stage 3 Handoff (C01–C13)
// ============================================================================
const OFFLINE_CLI_GUARD_SOURCE = `
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import child from "node:child_process";
import { basename } from "node:path";
const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const a = Array.isArray(args[0]) ? args[0] : args;
  const o = typeof a[0] === "object" ? a[0] : { port: a[0], host: a[1] };
  if (o.host !== "127.0.0.1" || !process.env.ARCH_RPC_PORT || String(o.port) !== process.env.ARCH_RPC_PORT) {
    throw new Error("Offline CLI contract blocked non-fixture network connection");
  }
  return Reflect.apply(original, this, args);
};
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) {
  const orig = child[name];
  child[name] = function (cmd, argv, ...rest) {
    if (!["exec", "execSync", "fork"].includes(name) &&
        (basename(cmd) === "esbuild" || (basename(cmd) === "git" && argv?.includes("rev-parse")))) {
      return orig.call(this, cmd, argv, ...rest);
    }
    throw new Error("Offline CLI contract blocked unexpected child process: " + basename(cmd).split(" ")[0]);
  };
}
syncBuiltinESMExports();
`;

describe("Unified CLI TargetTxSelector & Stage 3 Handoff (C01-C13)", { concurrency: 2 }, () => {
  const cliBlocks = [0, 1, 2, 3].map((i) => makeBlock({ number: 200 + i, predecessors: 1, top: null }));
  const hashList = (indices: readonly number[]) => indices.map((i) => cliBlocks[i]!.arbHash).sort();

  async function startMockReth(t: test.TestContext) {
    const mock = rpcFor(cliBlocks);
    const respond = async ({ method, params, id }: any) => {
      try {
        return { id, jsonrpc: "2.0", result: await mock.rpc(method, params) };
      } catch {
        return { id, jsonrpc: "2.0", error: { code: -32601, message: "fixture RPC unsupported" } };
      }
    };
    const server = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const data of req) chunks.push(data as Buffer);
        let body = Buffer.concat(chunks);
        if (req.headers["content-encoding"] === "gzip") body = gunzipSync(body);
        const q = JSON.parse(body.toString("utf8"));
        const out = Array.isArray(q) ? await Promise.all(q.map(respond)) : await respond(q);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(out));
      } catch {
        res.writeHead(400);
        res.end();
      }
    });
    await new Promise<void>((ok, fail) => {
      server.once("error", fail);
      server.listen(0, "127.0.0.1", () => ok());
    });
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return { ...mock, port: address.port };
  }

  function parseGapJson(stdout: string): any {
    const at = stdout.search(/\{\s*"gapReport"\s*:/);
    if (at >= 0) {
      const s = stdout.slice(at);
      for (const m of s.matchAll(/^\}\s*$/gm)) {
        try {
          return JSON.parse(s.slice(0, m.index! + 1));
        } catch {
          // keep scanning
        }
      }
      try {
        return JSON.parse(s.trim());
      } catch {
        // fall through
      }
    }
    assert.fail("CLI did not emit parseable --json gapReport");
  }

  async function invokeCli(
    t: test.TestContext,
    select: (ctx: { list: string; shadow: string; run: string }) => string[],
    opts: { replay?: boolean; withRun?: boolean } = {},
  ) {
    const replay = opts.replay ?? false;
    const withRun = opts.withRun ?? true;
    const dir = makeTempDir(t);
    const guardPath = join(dir, "offline-cli-guard.mjs");
    writeFileSync(guardPath, OFFLINE_CLI_GUARD_SOURCE, "utf8");

    const files = await writeRunArtifacts(dir, cliBlocks, {
      submissions: [makeSubmission(cliBlocks[0]!.victims[0]!)],
      observations: [
        makeOrderflowEvent(cliBlocks[0]!.victims[0]!, 200, "mev-blocker"),
        makeOrderflowEvent(cliBlocks[1]!.victims[0]!, 201, "servo"),
        makeOrderflowEvent(cliBlocks[2]!.victims[0]!, 202, "public-mempool", true),
      ],
    });
    const list = join(dir, "txs.txt");
    const shadow = join(dir, "manual-shadow.jsonl");
    writeFileSync(list, [cliBlocks[1]!.arbHash, cliBlocks[1]!.arbHash, cliBlocks[3]!.arbHash].join("\n") + "\n");
    writeFileSync(shadow, JSON.stringify(makeSubmission(cliBlocks[1]!.victims[0]!, 201)) + "\n");
    const out = join(dir, "out");
    const mock = await startMockReth(t);
    const flags = select({ list, shadow, run: files.run });

    const args = [
      "--import",
      "tsx",
      "--import",
      guardPath,
      join(SEARCHER_DIR, CLI_FILE),
      ...(withRun
        ? [
            "--live-run",
            files.run,
            "--live-runs-root",
            dir,
            "--orderflow-journal-dir",
            files.journal,
            "--from-block",
            "200",
            "--to-block",
            "203",
            "--gap-report",
          ]
        : []),
      "--json",
      "--out-dir",
      out,
      "--ready-pool-dir",
      join(dir, "ready"),
      "--no-auto-build-ready",
      "--no-shared-live-state",
      "--no-state-stream-replay",
      "--rpc-url",
      `http://127.0.0.1:${mock.port}`,
      ...(replay ? ["--max-replays", "0"] : ["--analyze-only"]),
      ...flags,
    ];

    const result = await runExecFile(process.execPath, args, {
      cwd: LISTENER_DIR,
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env,
        ARCH_RPC_PORT: String(mock.port),
        SEARCHER_DRY_RUN: "1",
        SEARCHER_BLOCKSCAN_SUBMIT: "0",
      },
    });
    assert.deepEqual(mock.unknown, []);
    const payload = withRun ? parseGapJson(result.stdout) : {};
    const report = payload.gapReport;
    if (withRun) assert.ok(Array.isArray(report.opportunities));
    assert.ok(mock.log.length > 0);
    if (!replay) {
      const summaryPath = join(out, "summary.json");
      if (existsSync(summaryPath)) assert.equal(readJson(summaryPath).replayGroupsExecuted, 0);
      assert.ok(!result.stdout.includes("phase=stage3-exec"));
    }
    return { report, payload, out, log: mock.log };
  }

  const checkTargets = (report: any, indices: readonly number[]) => {
    const hashes = report.opportunities
      .map((r: any) => r.txHash)
      .filter(Boolean)
      .sort();
    assert.deepEqual(hashes, hashList(indices));
    for (const row of report.opportunities.filter((r: any) => r.txHash)) {
      assert.equal(row.isStrictClosedLoopAtomic, true);
      assert.equal(row.strategyKind, "BACKRUN");
    }
  };

  for (const [id, title, flags, expected] of [
    ["C01", "bundled mode selects submission-linked winner only", () => ["--victim-mode", "bundled"], [0]],
    ["C02", "seen mode excludes filtered drops by default", () => ["--victim-mode", "seen"], [0, 1]],
    [
      "C03",
      "seen + --include-filtered-drops adds filtered victim",
      () => ["--victim-mode", "seen", "--include-filtered-drops"],
      [0, 1, 2],
    ],
    [
      "C04",
      "block-bribed-atomic includes unseen opportunities",
      () => ["--victim-mode", "block-bribed-atomic"],
      [0, 1, 2, 3],
    ],
    ["C05", "--tx combined with --live-run context", () => ["--tx", cliBlocks[1]!.arbHash], [1]],
    ["C06", "--tx-file combined with --live-run deduplicates hashes", ({ list }: any) => ["--tx-file", list], [1, 3]],
    ["C07", "--address inside --live-run runs 100% offline", () => ["--address", cliBlocks[1]!.from], [1]],
    ["C08", "--shadow-log combined with --live-run context", ({ shadow }: any) => ["--shadow-log", shadow], [1]],
    [
      "C09",
      "--strategy-kind + --backrun-source view filtering",
      () => ["--victim-mode", "seen", "--strategy-kind", "BACKRUN", "--backrun-source", "servo"],
      [1],
    ],
  ] as const) {
    test(`${id} | CLI ${title}`, async (t) => {
      const { report } = await invokeCli(t, flags);
      checkTargets(report, expected);
      if (id === "C04") {
        assert.ok(
          report.opportunities.some(
            (o: any) => o.txHash === cliBlocks[3]!.arbHash && o.backrunTriggerSources.includes("private-unseen"),
          ),
        );
      }
    });
  }

  test("C10 | Removing --analyze-only hands Gap-selected targets straight to Stage 3 plan", async (t) => {
    const { report, out } = await invokeCli(
      t,
      () => ["--victim-mode", "seen", "--strategy-kind", "BACKRUN", "--backrun-source", "servo"],
      { replay: true },
    );
    checkTargets(report, [1]);
    assert.equal(readJson(join(out, "summary.json")).replayGroupsExecuted, 0);
    const data = readJson(join(out, "replay-analysis-report.json"));
    const selected = data.transactions ?? data.records;
    assert.ok(Array.isArray(selected));
    const stageHashes = selected
      .map((o: any) => o.txHash ?? o.shadowWinnerTxHash)
      .filter(Boolean)
      .sort();
    assert.deepEqual(stageHashes, hashList([1]));
  });

  test("C11 | --export-regression-fixture exports selected single tx", async (t) => {
    const file = join(makeTempDir(t), "fixture.json");
    const { report } = await invokeCli(t, () => ["--tx", cliBlocks[1]!.arbHash, "--export-regression-fixture", file]);
    checkTargets(report, [1]);
    const fx = readJson(file);
    assert.deepEqual(
      fx.matches.map((x: any) => x.txHash),
      hashList([1]),
    );
  });

  test("C12 | Same-run --compare-run produces exact zero delta with identical view filters", async (t) => {
    const { report, payload } = await invokeCli(t, ({ run }) => [
      "--victim-mode",
      "seen",
      "--compare-run",
      run,
      "--backrun-source",
      "servo",
    ]);
    checkTargets(report, [1]);
    const d = payload.diff;
    assert.equal(d.currRunId, report.runId);
    assert.equal(d.prevRunId, report.runId);
    assert.deepEqual(Object.keys(d.byGapVerdictDelta).sort(), Object.keys(report.byGapVerdict).sort());
    for (const [k, v] of Object.entries<any>(d.byGapVerdictDelta)) {
      assert.equal(v.currCount, report.byGapVerdict[k].count);
      assert.equal(v.deltaCount, 0);
      assert.equal(v.deltaUeth, 0);
    }
  });

  test("C13 | Standalone --tx without --live-run preserves canonical strategy and skips Stage 3", async (t) => {
    const { out } = await invokeCli(t, () => ["--tx", cliBlocks[1]!.arbHash], { withRun: false });
    assert.equal(readJson(join(out, "summary.json")).replayGroupsExecuted, 0);
    const report = readJson(join(out, "replay-analysis-report.json"));
    const selected = report.transactions ?? report.records;
    assert.ok(Array.isArray(selected));
    assert.deepEqual(
      selected.map((o: any) => [o.txHash, o.strategyKind]),
      [[cliBlocks[1]!.arbHash, "BACKRUN"]],
    );
  });
});
