import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
  ContinuationMismatchError,
  EXIT_CONTINUATION_MISMATCH,
  LivePricingContinuationStore as Store,
  liveContinuationFiles,
  liveContinuationIdentity,
} from "../blockscan-live-continuation.js";
import { buildEffectiveMids, exportEffectiveMidReplayState } from "../blockscan-effective-mid.js";
import { BlockScanAmountReference } from "../blockscan-amount-reference.js";
import { ADDR } from "../../shared/constants/addresses.js";

test("L0 continuation store rejects mismatched pricing-kernel writers with exit code 78 and accepts L0-identical Ready/family updates", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "sql-l0-l1-resume-"));
  try {
    const prodRoot = join(tmp, "prod");
    const sameL0Root = join(tmp, "same-l0");
    const diffL0Root = join(tmp, "diff-l0");
    for (const root of [prodRoot, sameL0Root, diffL0Root]) {
      for (const dir of ["adapters", "shared", "searcher/venues", "searcher/simulator"]) {
        await mkdir(join(root, dir), { recursive: true });
      }
      for (const [f] of liveContinuationFiles().filter(([name]) =>
        /^(?:[^/]+|searcher\/[^/]+)\.ts$/.test(name),
      )) {
        await mkdir(dirname(join(root, f)), { recursive: true });
        await writeFile(join(root, f), f === "compiler.ts" && root === diffL0Root ? "// changed" : "// fixture");
      }
    }
    // Adding a single-family program file does NOT alter L0 (delegated to L1 edgePricingDigests).
    const addedRel = "searcher/venues/selector-native/selector-44ee1986-family/programs/curve-ng-metapool-2base.program.json";
    await mkdir(dirname(join(sameL0Root, addedRel)), { recursive: true });
    await writeFile(join(sameL0Root, addedRel), '{"variant":"curve-ng-metapool-2base"}');

    const ctx = { chainId: "1", fixedWethInput: "100", spreadBps: 10 };
    const idProd = liveContinuationIdentity(ctx, prodRoot);
    const idSameL0 = liveContinuationIdentity({ ...ctx, spreadBps: 25 }, sameL0Root);
    const idDiffL0 = liveContinuationIdentity(ctx, diffL0Root);
    assert.equal(idProd, idSameL0);
    assert.notEqual(idProd, idDiffL0);

    const out = join(tmp, "journal");
    const hash = "0x" + "11".repeat(32);
    const source = { number: 10, hash, generation: 1 };
    const raw = {
      sourceBlock: 10,
      sourceBlockHash: hash,
      generation: 1,
      graph: { edges: [] },
      mids: new Map(),
      coverage: { resolvedEdgeKeys: [] },
      pricingStateKeyByEdgeKey: new Map(),
    };
    const effective = await buildEffectiveMids({
      pricing: raw,
      weth: ADDR.WETH,
      fixedWethInput: 100n,
      gasCostWei: null,
      enumerationSpreadBps: 0,
      concurrency: 1,
      control: {},
      quote: async () => {
        throw Error("no edges");
      },
    });
    const baseline: any = {
      version: 1,
      identity: idProd,
      edgePricingDigests: new Map<string, string>(),
      pricing: {
        version: 1,
        raw,
        pricing: { ...raw, effectiveMids: effective },
        lineage: exportEffectiveMidReplayState(effective),
        disabledInstances: [],
      },
      startup: { version: 1, rows: [] },
      simRejects: { version: 1, routes: [], pools: [] },
      amounts: new BlockScanAmountReference().exportHistoricalBaseline(),
    };

    const writer = new Store(out, idProd);
    await writer.write(baseline);
    await writer.append({
      version: 2,
      source,
      previous: source,
      effective: null,
      disabled: [],
      amounts: new BlockScanAmountReference().takeContinuationDelta(),
      startup: { reset: false, rows: [] },
      simRejects: { reset: false, rows: [], routes: [], pools: [] } as any,
    });

    const sameL0Store = new Store(out, idSameL0);
    const loaded = await sameL0Store.read();
    assert.ok(loaded !== null);
    assert.equal(loaded.identity, idProd);

    const diffL0Store = new Store(out, idDiffL0);
    await assert.rejects(
      () => diffL0Store.read(),
      (err: unknown) =>
        err instanceof ContinuationMismatchError &&
        err.exitCode === EXIT_CONTINUATION_MISMATCH &&
        err.exitCode === 78,
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
