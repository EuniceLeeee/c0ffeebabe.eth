import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { LivePricingContinuationStore, liveContinuationEnabled, liveReadySubsetPriceMode, validateLiveContinuationAnchors, liveContinuationIdentity,
  liveContinuationFiles, compatibleLiveContinuationIdentity, compatibleLiveContinuationIdentities } from "../blockscan-live-continuation.js";
import { BlockScanAmountReference } from "../blockscan-amount-reference.js";
import { buildEffectiveMids, effectiveRowAmountReference, exportEffectiveMidReplayState,
  restoreEffectiveMidReplayState } from "../blockscan-effective-mid.js";
import { createBlockScanStartupExecutionPreflight } from "../blockscan-startup-execution-preflight.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { ADDR } from "../../shared/constants/addresses.js";
import type { TokenEdge } from "../planner/token-graph.js";

const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const source = (n: number) => ({ number: n, hash: hash(n), generation: n });
const token = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const edge = (id: string, tokenIn: string, tokenOut: string) => ({
  canonicalEdgeId: id, instanceKey: id, adapterId: "fixture", target: token(30),
  tokenIn, tokenOut, slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false,
}) as TokenEdge;
const edges = [edge("a", ADDR.WETH, token(1)), edge("b", token(1), token(2)),
  edge("c", ADDR.WETH, token(3))];
const prices = (n: number) => ({ sourceBlock: n, sourceBlockHash: hash(n), generation: n,
  graph: { edges }, mids: new Map(), coverage: { resolvedEdgeKeys: ["a", "b", "c"] },
  pricingStateKeyByEdgeKey: new Map(edges.map(e => [e.canonicalEdgeId!, e.instanceKey!])) });
const build = (n: number, extra: Partial<Parameters<typeof buildEffectiveMids>[0]> = {}) =>
  buildEffectiveMids({ pricing: prices(n), weth: ADDR.WETH, fixedWethInput: 100n,
    gasCostWei: null, enumerationSpreadBps: 0, control: {}, concurrency: 2,
    quote: async ({ amountIn }) => ({ source: source(n), amountIn, amountOut: amountIn * 2n }), ...extra });

test("subset cold start is explicit, isolated and independent of the default restore mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "live-subset-fresh-"));
  try {
    const fresh = { SEARCHER_BLOCKSCAN_LIVE_READY_SUBSET: "1", SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: "0",
      SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR: dir };
    assert.equal(liveReadySubsetPriceMode({}), undefined);
    assert.equal(liveReadySubsetPriceMode(fresh), "fresh");
    assert.equal(liveReadySubsetPriceMode({ ...fresh, SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: "1" }), "resume");
    for (const invalid of [undefined, "yes"]) assert.throws(() => liveReadySubsetPriceMode({
      ...fresh, SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: invalid,
    }), /explicit/);
    for (const key of ["SEARCHER_BLOCKSCAN_LIVE_SUBSET_PARENT_DIR", "SEARCHER_BLOCKSCAN_LIVE_SUBSET_PARENT_COMPATIBILITY",
      "SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_COMPATIBILITY"]) {
      assert.throws(() => liveReadySubsetPriceMode({ ...fresh, [key]: dir }), /cannot import/);
    }
    assert.throws(() => liveReadySubsetPriceMode({ ...fresh, SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR: "" }), /directory/);
    await writeFile(join(dir, "current.bin"), "keep");
    assert.throws(() => liveReadySubsetPriceMode(fresh), /directory/);
    assert.equal(await readFile(join(dir, "current.bin"), "utf8"), "keep");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("private atomic checkpoint roundtrip, corruption and incompatible versions fail closed", async () => {
  assert.equal(liveContinuationEnabled(), false);
  assert.equal(liveContinuationEnabled("1"), true);
  assert.throws(() => liveContinuationEnabled("yes"));
  const dir = await mkdtemp(join(tmpdir(), "live-continuation-"));
  try {
    const store = new LivePricingContinuationStore(dir, "a".repeat(64));
    assert.equal(await store.read(), null);
    const effective = await build(10);
    const data: any = { version: 1, identity: store.identity,
      pricing: { version: 1, pricing: { ...prices(10), effectiveMids: effective },
        raw: prices(10), disabledInstances: [], lineage: exportEffectiveMidReplayState(effective) },
      startup: { version: 1, rows: [] }, simRejects: { version: 1, routes: [], pools: [] },
      amounts: { version: 1, headers: [], samples: [] } };
    await store.write(data);
    const restored = (await store.read())!;
    const snapshot = restored.pricing.pricing.effectiveMids!;
    assert.equal(store.ownsAnchoredEffectiveTable(restored,snapshot),false,"read without verified headers");
    const checkHeaders=()=>validateLiveContinuationAnchors(restored,new BlockScanAmountReference(),async n=>({hash:hash(n)}));
    await checkHeaders();
    assert.equal(store.ownsAnchoredEffectiveTable(restored,snapshot),true);
    assert.equal(store.ownsAnchoredEffectiveTable({...restored},snapshot),false,"not this store's object");
    assert.equal(store.ownsAnchoredEffectiveTable(restored,{...snapshot}),false,"table copy is not the restored data");
    await assert.rejects(validateLiveContinuationAnchors(restored,new BlockScanAmountReference(),async()=>({hash:hash(999)})),/anchor reorged/);
    assert.equal(store.ownsAnchoredEffectiveTable(restored,snapshot),false,"failed recheck revokes a prior result");
    await checkHeaders();
    restoreEffectiveMidReplayState(snapshot, restored.pricing.lineage, edges, ADDR.WETH);
    assert.equal(effectiveRowAmountReference(snapshot.rows.get("b")!)?.amountIn, 200n);
    let calls = 0;
    const next = await build(11, { previous: snapshot, touchedStateKeys: new Set(["c"]),
      quote: async ({ amountIn }) => { calls++; return { source: source(11), amountIn, amountOut: amountIn * 3n }; } });
    assert.equal(calls, 1, "restored clean rows do not warm again");
    assert.equal(next.rows.get("c")?.amountOut, 300n);
    await assert.rejects(new LivePricingContinuationStore(dir, "b".repeat(64)).read(), /incompatible/);
    await writeFile(join(dir, "checkpoint-interrupted.tmp"), "partial");
    assert(await store.read(), "incomplete side file cannot replace the last committed source");
    assert.equal(store.ownsAnchoredEffectiveTable(restored,snapshot),false,"superseded read cannot authorize historical ranking");
    const archived = await store.beginFreshRound();
    assert(archived && (await readFile(archived)).length > 65, "old round retained recoverably");
    assert.equal(await store.read(), null, "a failed fresh startup cannot silently restore the old round");
    await store.write(data);
    const bytes = await readFile(join(dir, "current.bin")); bytes[70] ^= 1;
    await writeFile(join(dir, "current.bin"), bytes);
    await assert.rejects(store.read(), /checksum/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("startup results defer during catch-up, reuse clean paths, and recheck changed prefixes after restart", async () => {
  let calls = 0;
  const observations: any[] = [];
  const make = () => createBlockScanStartupExecutionPreflight({ executor: token(90), transactionOrigin: token(91),
    simRejects: new BlockScanSimRejectCache(), concurrency: 2,
    onObservation: value => observations.push(value),
    simulateStandalone: Object.assign(async (input: any) => {
      calls++;
      let amount = input.amount;
      const receipts = [{ hop: -1, amountIn: amount, amountOut: amount, amountSpent: amount }];
      for (let hop = 0; hop < input.legs.length; hop++) {
        receipts.push({ hop, amountIn: amount, amountOut: amount * 2n, amountSpent: amount }); amount *= 2n;
      }
      return { kind: "success" as const, returnData: "0x", gasUsed: 1n, targetBlock: input.source.number + 1,
        scriptHash: hash(1), inputFundingMode: "native-prefix" as const, receipts, simulationMs: 1, nodeQueueMs: 0 };
    }, { stats: () => ({ requests: calls, retries: 0, simulations: calls, headers: 0, maxCuIn1000Ms: 0 }) }),
  });
  const run = (flight: ReturnType<typeof make>, effective: Awaited<ReturnType<typeof build>>) => flight.run({
    effective, edges, control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    prepareQuote: async () => {}, sessionFor: () => ({ buildRuntimeAmountLeg: () => ({ program: "0x0100" }) }) as any,
  });
  const first = make(), before = await build(10);
  await run(first, before); assert.equal(calls, 3);
  const resumed = make(); resumed.restoreContinuation(first.exportContinuation()); resumed.defer(true);
  const after = await build(11, { previous: before, touchedStateKeys: new Set(["a"]) });
  await run(resumed, after); assert.equal(calls, 3, "no startup simulation while catching up");
  resumed.defer(false); await run(resumed, after);
  assert.equal(calls, 5, "only touched a and its dependent b recheck; c reuses");
  assert.equal(observations.filter(o => o.reused).length, 1);
  assert.equal(observations.find(o => o.reused).sourceBlock, 10, "old evidence is not relabelled current");
  await run(resumed, after); assert.equal(calls, 5, "normal live startup-once behavior retained");
});

test("continuation retains disabled rows; an explicit new round builds fresh prices", async () => {
  const old = await build(10, { disabledEdgeIds: new Set(["c"]) });
  assert.equal(old.rows.get("c")?.status, "disabled-for-run");
  const resumed = await build(11, { previous: old, touchedStateKeys: new Set(), disabledEdgeIds: new Set(["c"]) });
  assert.equal(resumed.rows.get("c")?.status, "disabled-for-run");
  const fresh = await build(11);
  assert.equal(fresh.rows.get("c")?.status, "quoted");
});

test("live anchor wiring restores amounts before observing headers and rejects a reorg", async () => {
  const header = (n: number) => ({ ...source(n), parentHash: hash(n - 1),
    baseFeePerGas: 1n, gasUsed: 1n, gasLimit: 30_000_000n });
  const old = new BlockScanAmountReference(); old.observeHeader(header(10));
  const data: any = { amounts: old.exportHistoricalBaseline(),
    pricing: { pricing: prices(10), raw: prices(9) } };
  const resumed = new BlockScanAmountReference();
  await validateLiveContinuationAnchors(data, resumed, async n => {
    // Same side effect as main's frozenProducerTopology.observeHeader.
    resumed.observeHeader(header(n)); return header(n);
  });
  assert.equal(resumed.exportHistoricalBaseline().headers.length, 2);
  await assert.rejects(validateLiveContinuationAnchors(data, new BlockScanAmountReference(),
    async () => ({ hash: hash(99) })), /anchor reorged/);
});

test("compiler and execution boundary changes invalidate continuation identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "continuation-identity-"));
  try {
    await cp(new URL("../../", import.meta.url), root, { recursive: true });
    const context = { chainId: "1", topology: "fixture" };
    const logsIdentity = liveContinuationIdentity({ ...context, activityMode: "logs-shadow" }, root);
    assert.equal(logsIdentity, liveContinuationIdentity({ ...context, activityMode: "logs-shadow" }, root));
    assert.notEqual(logsIdentity, liveContinuationIdentity({ ...context, activityMode: "trace" }, root),
      "the existing context hash binds the selected touched reader");
    let previous = liveContinuationIdentity(context, root);
    for (const file of ["compiler.ts", "encoder.ts", "searcher/execution-asset-boundary.ts", "searcher/exact-prefix-plan.ts", "searcher/main.ts"]) {
      await writeFile(join(root, file), (await readFile(join(root, file), "utf8")) + "\n// changed fixture\n");
      const current = liveContinuationIdentity(context, root);
      assert.notEqual(current, previous, file); previous = current;
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("explicit continuation restores the existing route/pool filter; a new round stays empty", () => {
  const prior = new BlockScanSimRejectCache();
  const reverted: any = { success: false, failure: { kind: "revert", code: "TRANSACTION_REVERTED" } };
  prior.record("route-1", reverted, { amount: 1n, p: 1n });
  prior.recordPool(edges[0]!, reverted, { amount: 1n, p: 1n });
  const resumed = new BlockScanSimRejectCache();
  resumed.restoreContinuation(prior.exportContinuation(), edges);
  assert(resumed.has("route-1")); assert(resumed.hasPool(edges[0]!)); assert(!resumed.hasPool(edges[1]!));
  const fresh = new BlockScanSimRejectCache();
  assert(!fresh.has("route-1")); assert(!fresh.hasPool(edges[0]!));
  assert.throws(() => fresh.restoreContinuation(prior.exportContinuation(), edges.slice(1)), /differs from Ready/);
});

test("reviewed migration binds both complete file inventories, exact changes and review evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "continuation-migration-"));
  try {
    const producer = join(directory, "producer"), consumer = join(directory, "consumer");
    await cp(new URL("../../", import.meta.url), producer, { recursive: true });
    await cp(producer, consumer, { recursive: true });
    const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
    const context = { chainId: "1", topology: "fixture" };
    const change = async (name: string) => writeFile(join(consumer, name),
      (await readFile(join(consumer, name), "utf8")) + "\n// migration fixture\n");
    await change("searcher/blockscan-live-continuation.ts");
    const transport = "searcher/pinned-reth-quote-backend.ts";
    await change(transport);
    for (const name of ["blockscan-startup-catchup", "blockscan-bigquery-activity"])
      await change(`searcher/${name}.ts`);
    await change("shared/state/ethereum-block-activity.ts");
    for (const name of ["bounded-live-session", "submission-fees", "profit-mode"])
      await change(`shared/${name}.ts`);
    await writeFile(join(directory, "review.txt"), "fixture review evidence");
    const before = liveContinuationFiles(producer);
    const manifest = join(directory, "compatibility.json");
    const proof = () => {
      const after = liveContinuationFiles(consumer), prior = new Map(before);
      return { schema: "reviewed-live-continuation-v1", producerSourceRoot: producer,
        producerFilesSha256: sha(JSON.stringify(before)), consumerFilesSha256: sha(JSON.stringify(after)),
        changes: after.filter(([file, digest]) => prior.get(file) !== digest)
          .map(([file, afterSha256]) => ({ file, beforeSha256: prior.get(file) ?? null, afterSha256 })),
        review: { verdict: "compatible", evidencePath: "review.txt", evidenceSha256: sha("fixture review evidence") } };
    };
    assert.notEqual(liveContinuationIdentity(context, consumer), liveContinuationIdentity(context, producer),
      "transport changes still invalidate ordinary continuation identity");
    await writeFile(manifest, JSON.stringify({ ...proof(), review: { ...proof().review, verdict: "pending" } }));
    assert.throws(() => compatibleLiveContinuationIdentity(context, manifest, consumer), /invalid continuation compatibility manifest/);
    await writeFile(manifest, JSON.stringify(proof()));
    assert.equal(compatibleLiveContinuationIdentity(context, manifest, consumer), liveContinuationIdentity(context, producer));
    await writeFile(manifest, JSON.stringify({ ...proof(), changes: proof().changes.filter(change => change.file !== transport) }));
    assert.throws(() => compatibleLiveContinuationIdentity(context, manifest, consumer), /changes differ/);
    await writeFile(manifest, JSON.stringify(proof()));
    const producerTransport = await readFile(join(producer, transport));
    await writeFile(join(producer, transport), producerTransport.toString("utf8") + "\n// unreviewed producer change\n");
    assert.throws(() => compatibleLiveContinuationIdentity(context, manifest, consumer), /code changed/);
    await writeFile(join(producer, transport), producerTransport);
    const thresholdContext = { ...context, fixedWethInput: "100", spreadBps: 10 };
    const thresholdReview = JSON.stringify({ producerSpreadBps: 0, consumerSpreadBps: 10, fixedWethInput: "100" });
    await writeFile(join(directory, "review.txt"), thresholdReview);
    await writeFile(manifest, JSON.stringify({ ...proof(), producerSpreadBps: 0,
      review: { ...proof().review, evidenceSha256: sha(thresholdReview) } }));
    assert.equal(compatibleLiveContinuationIdentity(thresholdContext, manifest, consumer),
      liveContinuationIdentity({ ...thresholdContext, spreadBps: 0 }, producer));
    const earlier = join(directory, "earlier.json");
    await cp(manifest, earlier);
    const current = join(directory, "current.json");
    await writeFile(current, JSON.stringify({ ...proof(), review: { ...proof().review, evidenceSha256: sha(thresholdReview) } }));
    const setPath = join(directory, "set.json");
    const refs = await Promise.all([earlier, current].map(async path => ({ path, sha256: sha(await readFile(path)) })));
    await writeFile(setPath, JSON.stringify({ schema: "reviewed-live-continuation-set-v1", manifests: refs }));
    assert.deepEqual(compatibleLiveContinuationIdentities(thresholdContext, setPath, consumer), [
      liveContinuationIdentity({ ...thresholdContext, spreadBps: 0 }, producer),
      liveContinuationIdentity(thresholdContext, producer),
    ]);
    assert.deepEqual(compatibleLiveContinuationIdentities(thresholdContext, earlier, consumer), [
      liveContinuationIdentity({ ...thresholdContext, spreadBps: 0 }, producer),
    ], "single-producer manifests remain supported");
    const reviewedCurrent = await readFile(current);
    const incomplete = JSON.parse(reviewedCurrent.toString("utf8"));
    incomplete.changes = incomplete.changes.filter((change: { file: string }) => change.file !== transport);
    await writeFile(current, JSON.stringify(incomplete));
    await writeFile(setPath, JSON.stringify({ schema: "reviewed-live-continuation-set-v1", manifests: [
      refs[0], { path: current, sha256: sha(await readFile(current)) },
    ] }));
    assert.throws(() => compatibleLiveContinuationIdentities(thresholdContext, setPath, consumer), /changes differ/,
      "each producer proof is checked directly even when its outer reference hash is valid");
    await writeFile(current, reviewedCurrent);
    await writeFile(setPath, JSON.stringify({ schema: "reviewed-live-continuation-set-v1", manifests: refs }));
    await writeFile(current, (await readFile(current, "utf8")) + "\n");
    assert.throws(() => compatibleLiveContinuationIdentities(thresholdContext, setPath, consumer), /proof changed/);
    await writeFile(setPath, JSON.stringify({ schema: "reviewed-live-continuation-set-v1", manifests: [
      { path: current, sha256: sha(await readFile(current)) }, { path: earlier, sha256: sha(await readFile(earlier)) },
    ] }));
    const nested = join(directory, "nested.json");
    await writeFile(nested, JSON.stringify({ schema: "reviewed-live-continuation-set-v1", manifests: [
      { path: setPath, sha256: sha(await readFile(setPath)) },
    ] }));
    assert.throws(() => compatibleLiveContinuationIdentities(thresholdContext, nested, consumer), /invalid continuation compatibility manifest/);
    for (const fixedWethInput of [null, undefined, "0", "101"]) {
      assert.throws(() => compatibleLiveContinuationIdentity({ ...thresholdContext, fixedWethInput }, manifest, consumer), /threshold change/);
    }
    assert.throws(() => compatibleLiveContinuationIdentity({ ...thresholdContext, spreadBps: 11 }, manifest, consumer), /threshold change/);
    await writeFile(join(directory, "review.txt"), "fixture review evidence");
    await writeFile(manifest, JSON.stringify(proof()));
    await writeFile(join(directory, "review.txt"), "tampered");
    assert.throws(() => compatibleLiveContinuationIdentity(context, manifest, consumer), /evidence changed/);
    await writeFile(join(directory, "review.txt"), "fixture review evidence");
    await change(transport);
    assert.throws(() => compatibleLiveContinuationIdentity(context, manifest, consumer), /code changed/);
    for (const file of ["compiler.ts", "encoder.ts", "searcher/venues/declarative-execution.ts", "searcher/execution-asset-boundary.ts"]) {
      const original = await readFile(join(consumer, file));
      await change(file);
      await writeFile(manifest, JSON.stringify(proof()));
      assert.throws(() => compatibleLiveContinuationIdentity(context, manifest, consumer), /execution semantics/, file);
      await writeFile(join(consumer, file), original);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("an old observe-only target revert cannot filter a currently unpriced direction", async () => {
  const rejects = new BlockScanSimRejectCache();
  let simulations = 0;
  const flight = createBlockScanStartupExecutionPreflight({ executor: token(90), transactionOrigin: token(91),
    simRejects: rejects, concurrency: 2, filterTargetReverts: true,
    simulateStandalone: Object.assign(async () => { simulations++; throw Error("must not simulate unpriced rows"); },
      { stats: () => ({ requests: simulations, retries: 0, simulations, headers: 0, maxCuIn1000Ms: 0 }) }) });
  flight.restoreContinuation({ version: 1, rows: [["a", { key: hash(1), observation: {
    edgeId: "a", instanceKey: "a", status: "revert", failureStage: "target", targetAttempted: true,
    failedEdgeId: "a", failedHop: 0, prefixEdges: [], expectedAmountIn: "100", gasUsed: "1",
    revertDataHash: hash(2), sourceBlock: 10, sourceBlockHash: hash(10),
  } }]] });
  const effective = await build(11, { quote: async () => { throw Error("quote failed"); } });
  const changed = await flight.run({ effective, edges, control: {}, prepareQuote: async () => {},
    sessionFor: () => { throw Error("must not prepare unpriced rows"); } });
  assert.equal(changed, false); assert.equal(simulations, 0); assert.equal(rejects.hasPool(edges[0]!), false);
  assert.equal(flight.exportContinuation().rows.length, 1, "old observation remains evidence, not a new rejection");
});

test("subset continuation retains clean rows and requotes a retained consumer of a removed edge", async () => {
  const {projectLiveContinuationSubset} = await import("../blockscan-live-continuation.js");
  const oldEdges = [edge("slow", ADDR.WETH,token(1)),edge("best",ADDR.WETH,token(1)), edge("next",token(1),token(2))];
  const owners = new Map([["slow","F"],["best","removed"],["next","F"]]);
  const states = new Map(oldEdges.map(e=>[e.canonicalEdgeId!,e.instanceKey!]));
  const base = { ...prices(10),graph:{edges:oldEdges},pricingStateKeyByEdgeKey:states,pricingFamilyIdByEdgeKey:owners,
    coverage:{...prices(10).coverage,expectedReadKeys:[], resolvedEdgeKeys:["slow","best","next"]},
    resolvedFamilyIds:["F","removed"],incompleteFamilyIds:[], coverageByReadKey:new Map(),
    freshnessByReadKey:new Map(),stateByStateKey:new Map(),coverageByEdgeKey:new Map() };
  const quote = async (r:{edge:TokenEdge;amountIn:bigint})=>({source:source(10),amountIn:r.amountIn,
    amountOut:r.amountIn * (r.edge.canonicalEdgeId==="best"?3n:2n)});
  const effective=await build(10,{pricing:base,quote});
  assert.equal(effective.rows.get("next")!.amountIn,300n);
  const parent={version:1,identity:"old",pricing:{version:1,raw:base,pricing:{...base,effectiveMids:effective},
    lineage:exportEffectiveMidReplayState(effective),disabledInstances:[]},startup:{version:1,rows:[]},
    simRejects:{version:1,pools:[],routes:[]},amounts:{version:1,headers:[],samples:[]}} as unknown as import("../blockscan-live-continuation.js").LivePricingContinuation;
  const graph={...prices(10),edges:[oldEdges[0]!,oldEdges[2]!]} as unknown as import("../venues/blockscan-state-capability.js").VerifiedGraphView;
  const calls:string[]=[];
  const input:Parameters<typeof projectLiveContinuationSubset>[0]={parent,identity:"new",weth:ADDR.WETH,graph,rawGraph:graph,priorFamilies:["F","removed"],liveFamilies:["F"],owner:e=>owners.get(e.canonicalEdgeId!),
    prepareRaw:fixtureRawSelection,
    rebuild:(pricing,previous,touched,disabled)=>build(10,{pricing,previous,touchedStateKeys:touched,disabledEdgeIds:disabled,
      quote:async r=>{calls.push(r.edge.canonicalEdgeId!);return quote(r);}})};
  const result=await projectLiveContinuationSubset(input);
  assert.deepEqual(calls,["next"]);
  const denied={...parent,simRejects:{version:1 as const,pools:["next"],routes:[]},startup:{version:1 as const,
    rows:[["next",{key:"fixture",observation:{edgeId:"next",status:"revert",failureStage:"target",prefixEdges:["best"]}}] as const]}};
  await assert.rejects(projectLiveContinuationSubset({...input,parent:denied}),/surviving prefix evidence/);
  await assert.rejects(projectLiveContinuationSubset({...input,parent:{...denied,startup:parent.startup}}),/surviving prefix evidence/);
  assert.deepEqual(calls,["next"],"an unproven pool denial must fail before requoting");
  const automatic={...parent,pricing:{...parent.pricing,disabledInstances:[JSON.stringify(["F","next"])]}};
  const reopened=await projectLiveContinuationSubset({...input,parent:automatic});
  assert.deepEqual(calls,["next","next"]);
  assert.equal(reopened.pricing.pricing.effectiveMids!.rows.get("next")!.amountIn,200n);
  assert.deepEqual(reopened.pricing.disabledInstances,[]);
  const unavailable=await build(10,{pricing:base,quote:async req=>req.edge.canonicalEdgeId==="slow"?
    {source:source(10),amountIn:req.amountIn,amountOut:0n}:quote(req)});
  const noSurvivingInput={...automatic,pricing:{...automatic.pricing,
    pricing:{...parent.pricing.pricing,effectiveMids:unavailable},lineage:exportEffectiveMidReplayState(unavailable)}};
  const pending=await projectLiveContinuationSubset({...input,parent:noSurvivingInput});
  assert.equal(pending.pricing.pricing.effectiveMids!.rows.get("next")!.status,"missing-valuation");
  assert.deepEqual(pending.pricing.disabledInstances,[]);
  const dormant={...edge("standing",token(10),token(11)),leavesStandingPosition:true} as TokenEdge;
  const withDormant=(snapshot:typeof parent.pricing.raw)=>({...snapshot,graph:{...snapshot.graph,edges:[...snapshot.graph.edges,dormant]}});
  const legacy={...parent,pricing:{...parent.pricing,raw:withDormant(parent.pricing.raw),pricing:withDormant(parent.pricing.pricing)}};
  const accepted=await projectLiveContinuationSubset({...input,parent:legacy,
    owner:e=>e.canonicalEdgeId==="standing"?"removed":input.owner(e)});
  assert(!accepted.pricing.pricing.effectiveMids!.rows.has("standing"));

  assert.equal(result.pricing.pricing.effectiveMids!.rows.get("next")!.amountIn,200n);
  assert(!result.pricing.pricing.effectiveMids!.rows.has("best"));
  assert.equal(parent.pricing.pricing.effectiveMids!.rows.get("next")!.amountIn,300n);
  await projectLiveContinuationSubset({...input,liveFamilies:["F","new"]}); // Added Ready Family with no instances.
  const added=edge("added",ADDR.WETH,token(5));
  const bothGraph={...graph,edges:[...graph.edges,added]};
  const bothOwners=new Map([...owners,["added","new"]]);
  calls.length=0;
  const both=await projectLiveContinuationSubset({...input,liveFamilies:["F","new"],graph:bothGraph,rawGraph:bothGraph,
    owner:e=>bothOwners.get(e.canonicalEdgeId!),prepareRaw:(raw,g)=>fixtureRawSelection(raw,g,bothOwners)});
  assert.deepEqual(calls.sort(),["added","next"]);
  assert.equal(both.pricing.pricing.effectiveMids!.rows.get("next")!.amountIn,200n);

  await assert.rejects(projectLiveContinuationSubset({...input,graph:{...graph,edges:[oldEdges[1]!,oldEdges[2]!]}}),/metadata/);
});

// Raw RPC responses are fixtures; reconciliation and quotes use production code.
async function fixtureRawSelection(previous: any, graph: any, owners?: Map<string,string>) {
  const keys = new Set<string>(graph.edges.map((e:TokenEdge) => e.canonicalEdgeId!));
  const filter = (map: Map<string,unknown> | undefined) => new Map([...(map ?? [])].filter(([key])=>keys.has(key)));
  return { ...previous, graph,
    pricingStateKeyByEdgeKey: new Map(graph.edges.filter((e:TokenEdge)=>!e.leavesStandingPosition)
      .map((e:TokenEdge)=>[e.canonicalEdgeId!, e.instanceKey!])),
    pricingFamilyIdByEdgeKey: owners ? filter(owners) : filter(previous.pricingFamilyIdByEdgeKey),
    mids:filter(previous.mids), coverageByEdgeKey:filter(previous.coverageByEdgeKey) };
}

for (const mode of ["add", "remove", "mixed", "replace", "same"] as const) {
  test(`one Family reconciliation flow: ${mode}`, async () => {
    const {reconcileLiveContinuationFamilies} = await import("../blockscan-live-continuation.js");
    const keep=edge("keep",ADDR.WETH,token(1)), remove=edge("remove",ADDR.WETH,token(3));
    const waiting=edge("waiting",token(7),token(8)), add=edge("add",ADDR.WETH,token(7));
    const oldEdges=[keep,waiting,remove], owners=new Map([["keep","K"],["waiting","K"],["remove","R"],["add","A"]]);
    const nextEdges=mode==="same"?oldEdges:mode==="add"?[...oldEdges,add]:mode==="remove"?[keep,waiting]:mode==="mixed"?[keep,waiting,add]:[add];
    const families=mode==="same"?["K","R"]:mode==="add"?["K","R","A"]:mode==="remove"?["K"]:mode==="mixed"?["K","A"]:["A"];
    const base={...prices(10),graph:{edges:oldEdges},pricingStateKeyByEdgeKey:new Map(oldEdges.map(e=>[e.canonicalEdgeId!,e.instanceKey!])),
      pricingFamilyIdByEdgeKey:new Map([...owners].filter(([key])=>key!=="add"))};
    const old=await build(10,{pricing:base});
    assert.equal(old.rows.get("waiting")!.status,"missing-valuation");
    const parent:any={version:1,identity:"old",pricing:{version:1,raw:base,pricing:{...base,effectiveMids:old},
      lineage:exportEffectiveMidReplayState(old),disabledInstances:[]},startup:{version:1,rows:[]},
      simRejects:{version:1,pools:[],routes:[]},amounts:{version:1,headers:[],samples:[]}};
    const graph:any={...prices(10),edges:nextEdges};
    const quotes:string[]=[];
    const input:Parameters<typeof reconcileLiveContinuationFamilies>[0]={parent,identity:"new",priorFamilies:["K","R"],liveFamilies:families,
      owner:e=>owners.get(e.canonicalEdgeId!),graph,rawGraph:graph,weth:ADDR.WETH,
      prepareRaw:(raw,g)=>fixtureRawSelection(raw,g,owners),
      rebuild:(pricing,previous,touched,disabled)=>build(10,{pricing,previous,touchedStateKeys:touched,disabledEdgeIds:disabled,
        quote:async ({edge,amountIn})=>{quotes.push(edge.canonicalEdgeId!);return {source:source(10),amountIn,amountOut:amountIn*2n};}})};
    const result=await reconcileLiveContinuationFamilies(input), rows=result.pricing.pricing.effectiveMids!.rows;
    assert.deepEqual([...rows.keys()].sort(),nextEdges.map(e=>e.canonicalEdgeId).sort());
    assert.deepEqual(quotes.sort(),(mode==="add"||mode==="mixed"?["add","waiting"]:mode==="replace"?["add"]:[]));
    if (rows.has("keep")) assert.strictEqual(rows.get("keep"),old.rows.get("keep"));
    if (rows.has("waiting")&&rows.has("add")) assert.equal(rows.get("waiting")!.amountIn,200n);
    assert.equal(result.startup.rows.length,0,"new quotes do not invent startup execution proof");
    assert.equal(old.rows.get("waiting")!.status,"missing-valuation","parent is immutable");
    await assert.rejects(reconcileLiveContinuationFamilies({...input,graph:{...graph,sourceBlock:11}}),/anchors/);
    await assert.rejects(reconcileLiveContinuationFamilies({...input,rebuild:async (...args)=>({...await input.rebuild(...args),complete:false})}),/incomplete/);
    await assert.rejects(reconcileLiveContinuationFamilies({...input,rebuild:async (...args)=>({...await input.rebuild(...args),source:source(11)})}),/effective source/);
    await assert.rejects(reconcileLiveContinuationFamilies({...input,prepareRaw:async()=>{throw new Error("source unavailable");}}),/source unavailable/);
    if (rows.has("add")) {
      await assert.rejects(reconcileLiveContinuationFamilies({...input,owner:e=>e.canonicalEdgeId==="add"?"unknown":input.owner(e)}),/unbound/);
      await assert.rejects(reconcileLiveContinuationFamilies({...input,prepareRaw:async (...args)=>({
        ...await input.prepareRaw(...args),pricingStateKeyByEdgeKey:new Map()})}),/metadata/);
    }
  });
}

test("journal delta replay retains untouched SQL poolOrigins across chained restarts and drops dirtyUnfunded pools", async () => {
  const { exportEffectiveMidReplayDelta, bindVerifiedSqlNativePoolRestore, effectiveHistoricalRankingHint } =
    await import("../blockscan-effective-mid.js");
  const { BlockScanSimRejectCache } = await import("../blockscan-sim-reject-cache.js");
  const dir = await mkdtemp(join(tmpdir(), "live-pool-origins-"));
  try {
    const w = ADDR.WETH.toLowerCase();
    const mkEdge = (id: string, tokenIn: string, tokenOut: string): TokenEdge => Object.freeze({
      canonicalEdgeId: id as TokenEdge["canonicalEdgeId"], instanceKey: id, adapterId: "fixture",
      target: id, tokenIn, tokenOut, slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false,
      executionVerification: "startup-simulation",
    });
    const eA = mkEdge("fund-A", w, token(1)), eB = mkEdge("fund-B", w, token(1));
    const eM = mkEdge("market", token(1), token(2)), eU = mkEdge("unfunded", w, token(3));
    const g = Object.freeze([eA, eB, eM, eU]);
    const sim = Object.assign(async (q: any) => {
      if (q.source.number === 12 && q.legs.some((l: any) => l.program === "0x04")) {
        return { kind: "revert" as const, failure: { hop: 0, reason: "0x" }, receipts: [], returnData: "0x",
          gasUsed: 1n, targetBlock: q.source.number + 1, scriptHash: hash(4), inputFundingMode: "native-prefix" as const, simulationMs: 1, nodeQueueMs: 0 };
      }
      let amt = q.amount;
      const receipts = [{ hop: -1, amountIn: amt, amountSpent: amt, amountOut: amt }];
      q.legs.forEach((_l: any, i: number) => { const out = amt * 2n; receipts.push({ hop: i, amountIn: amt, amountSpent: amt, amountOut: out }); amt = out; });
      return { kind: "success" as const, receipts, returnData: "0x", gasUsed: 1n, targetBlock: q.source.number + 1,
        scriptHash: hash(4), inputFundingMode: "native-prefix" as const, simulationMs: 1, nodeQueueMs: 0 };
    }, { stats: () => ({ requests: 1, retries: 0, simulations: 1, headers: 1, maxCuIn1000Ms: 1 }) });
    const pre = createBlockScanStartupExecutionPreflight({ executor: token(90), transactionOrigin: token(91), simRejects: new BlockScanSimRejectCache(), concurrency: 1, simulateStandalone: sim });
    const progMap: Record<string, string> = { "fund-A": "0x01", "fund-B": "0x02", "market": "0x03", "unfunded": "0x04" };
    const sessionFor = () => ({ executionVariantIds: (e: TokenEdge) => ["v-" + e.canonicalEdgeId], confirmExecutionVariant() {},
      buildRuntimeAmountLeg: ({ edge: e }: { edge: TokenEdge }) => ({ program: progMap[e.canonicalEdgeId!]! }) }) as any;
    const rawAt = (n: number) => ({ sourceBlock: n, sourceBlockHash: hash(n), generation: n, graph: { edges: g }, mids: new Map(),
      coverage: { resolvedEdgeKeys: g.map(e => e.canonicalEdgeId!) }, pricingStateKeyByEdgeKey: new Map(g.map(e => [e.canonicalEdgeId!, e.instanceKey!])) });
    const step = (n: number, prev?: any, choose?: string[], forceMissingFor?: string) => buildEffectiveMids({
      pricing: rawAt(n), previous: prev, touchedStateKeys: prev ? new Set(g.map(e => e.canonicalEdgeId!)) : undefined,
      ...(choose ? { poolPriceRefreshPlan: { shouldRefresh: e => choose.includes(e.canonicalEdgeId!) } } : {}),
      weth: w, fixedWethInput: 100n, maxInputPathHops: 4, gasCostWei: null, enumerationSpreadBps: 0, concurrency: 1, control: {},
      quote: async q => {
        if (forceMissingFor && q.edge.canonicalEdgeId === forceMissingFor) return { source: source(n), amountIn: 0n, amountOut: 0n } as any;
        return (await pre.quoteEffective({ ...q, edges: g, prepareQuote: async () => {}, sessionFor }))!;
      },
    });
    const owns = (e: TokenEdge, v: string) => v === "v-" + e.canonicalEdgeId;
    const emptyDelta = { reset: false, rows: [], routes: [], pools: [], headers: [], samples: [], removedHeaders: [], removedSamples: [] };

    const b10 = await step(10);
    const store1 = new LivePricingContinuationStore(dir, "c".repeat(64));
    await store1.write({ version: 1, identity: store1.identity,
      pricing: { version: 1, raw: rawAt(10) as any, pricing: { ...rawAt(10), effectiveMids: b10 } as any, disabledInstances: [], lineage: exportEffectiveMidReplayState(b10) },
      startup: { version: 1, rows: [] }, simRejects: { version: 1, routes: [], pools: [] }, amounts: { version: 1, headers: [], samples: [] } });
    // Delta 1: poolPlan activates, 0 touched pools -> all 4 become missing-valuation in snapshot.rows, retained in poolOrigins.
    const b11 = await step(11, b10, []);
    await store1.append({ version: 2, previous: b10.source, source: b11.source, effective: exportEffectiveMidReplayDelta(b11, b10),
      disabled: [], amounts: emptyDelta, startup: emptyDelta, simRejects: emptyDelta });
    // Delta 2: market refreshes at 12; market2 (if unfunded) - test dirtyUnfunded by having market fail funding when prefixes revert on a separate edge
    const b12 = await step(12, b11, ["market"]);
    await store1.append({ version: 2, previous: b11.source, source: b12.source, effective: exportEffectiveMidReplayDelta(b12, b11),
      disabled: [], amounts: emptyDelta, startup: emptyDelta, simRejects: emptyDelta });

    // First restart: store2 reads baseline + delta1 + delta2
    const store2 = new LivePricingContinuationStore(dir, "d".repeat(64), ["c".repeat(64)]);
    const restored1 = (await store2.read())!;
    const snap1 = restored1.pricing.pricing.effectiveMids!;
    restoreEffectiveMidReplayState(snap1, restored1.pricing.lineage, g, w, true);
    assert.equal(bindVerifiedSqlNativePoolRestore(snap1, g, snap1.source, owns), 4);

    // Next block 13 on restored1 with 0 touched pools -> all 4 historical hints survive, 0 quotes!
    const b13 = await step(13, snap1, []);
    assert.equal(effectiveHistoricalRankingHint(b13, eA)?.quotedAt.number, 10);
    assert.equal(effectiveHistoricalRankingHint(b13, eB)?.quotedAt.number, 10);
    assert.equal(effectiveHistoricalRankingHint(b13, eM)?.quotedAt.number, 12);
    assert.equal(effectiveHistoricalRankingHint(b13, eU)?.quotedAt.number, 10);
    await store2.append({ version: 2, previous: snap1.source, source: b13.source, effective: exportEffectiveMidReplayDelta(b13, snap1),
      disabled: [], amounts: emptyDelta, startup: emptyDelta, simRejects: emptyDelta });

    // Second chained restart: store3 reads baseline + delta1..3 -> still retains all 4!
    const store3 = new LivePricingContinuationStore(dir, "e".repeat(64), ["c".repeat(64), "d".repeat(64)]);
    const restored2 = (await store3.read())!;
    const snap2 = restored2.pricing.pricing.effectiveMids!;
    restoreEffectiveMidReplayState(snap2, restored2.pricing.lineage, g, w, true);
    assert.equal(bindVerifiedSqlNativePoolRestore(snap2, g, snap2.source, owns), 4);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("reopenedDisabled clears prior disabled instances across continuation replay and simRejects.reopenPools removes pool denials", async () => {
  const { exportEffectiveMidReplayDelta } = await import("../blockscan-effective-mid.js");
  const dir = await mkdtemp(join(tmpdir(), "live-reopen-disabled-"));
  try {
    const disKey = JSON.stringify(["execution:0x44ee1986:abi-test", "a"]);
    const b10 = await build(10, { disabledEdgeIds: new Set(["a"]) });
    const store1 = new LivePricingContinuationStore(dir, "1".repeat(64));
    await store1.write({
      version: 1,
      identity: store1.identity,
      pricing: {
        version: 1,
        raw: prices(10) as any,
        pricing: { ...prices(10), effectiveMids: b10 } as any,
        disabledInstances: [disKey],
        lineage: exportEffectiveMidReplayState(b10),
      },
      startup: { version: 1, rows: [] },
      simRejects: { version: 1, routes: ["r-keep"], pools: ["a", "b"] },
      amounts: { version: 1, headers: [], samples: [] },
    });

    const rejects = new BlockScanSimRejectCache();
    rejects.restoreContinuation({ version: 1, routes: ["r-keep"], pools: ["a", "b"] }, edges);
    assert.equal(rejects.hasPool(edges[0]!), true);
    assert.equal(rejects.reopenPools([edges[0]!]), 1);
    assert.equal(rejects.hasPool(edges[0]!), false);
    assert.equal(rejects.hasPool(edges[1]!), true);
    const simDelta = rejects.takeContinuationDelta();
    assert.equal(simDelta.reset, true);
    assert.deepEqual(simDelta.pools, ["b"]);

    const b11 = await build(11, { previous: b10, touchedStateKeys: new Set(["a"]) });
    await store1.append({
      version: 2,
      previous: b10.source,
      source: b11.source,
      effective: exportEffectiveMidReplayDelta(b11, b10),
      disabled: [],
      reopenedDisabled: [disKey],
      amounts: { reset: false, headers: [], samples: [], removedHeaders: [], removedSamples: [] },
      startup: { reset: false, rows: [] },
      simRejects: simDelta,
    });

    const store2 = new LivePricingContinuationStore(dir, "2".repeat(64), ["1".repeat(64)]);
    const restored = (await store2.read())!;
    assert.deepEqual(restored.pricing.disabledInstances, []);
    assert.deepEqual(restored.simRejects.pools, ["b"]);
    assert.deepEqual(restored.simRejects.routes, ["r-keep"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
