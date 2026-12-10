import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  analyzeLiveEnumerationNoise,
  formatLiveEnumerationNoiseMarkdown,
} from "../analyze-live-enumeration-noise.js";

test("analyzeLiveEnumerationNoise computes exact noise rate, signal rate, and selector/pool attribution without touching live path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "live-noise-test-"));
  try {
    const outDir = join(dir, "output");
    mkdirSync(outDir, { recursive: true });

    // Formal window: 100..101 (block 99 is pre-formal warmup, block 102 is superseded)
    writeFileSync(
      join(dir, "terminal.json"),
      JSON.stringify({ first: 100, last: 101, formal: 2, reason: "block_limit" }) + "\n",
    );

    const routesLines = [
      JSON.stringify({
        type: "block_scan_route_catalog",
        schema_version: 2,
        catalog_epoch: 1,
        route_ref: 1,
        route_id: "0xroute1",
        edge_ids: ["e1", "e2"],
        token_ring: ["0xweth", "0xusdc", "0xweth"],
        venue_path: [
          ["execution:0x128acb08:abi-aaa:call", "0xpool_good_v3"],
          ["execution:0x022c0d9f:abi-bbb:call", "0xpool_good_v2"],
        ],
        flash_token: "0xweth",
      }),
      JSON.stringify({
        type: "block_scan_route_catalog",
        schema_version: 2,
        catalog_epoch: 1,
        route_ref: 2,
        route_id: "0xroute2",
        edge_ids: ["e3", "e4"],
        token_ring: ["0xweth", "0xsynth", "0xweth"],
        venue_path: [
          ["execution:0x128acb08:abi-aaa:call", "0xpool_good_v3"],
          ["execution:0xdf791e50:abi-ccc:call", "0xpool_noisy_synth"],
        ],
        flash_token: "0xweth",
      }),
      JSON.stringify({
        type: "block_scan_route_catalog",
        schema_version: 2,
        catalog_epoch: 1,
        route_ref: 3,
        route_id: "0xroute3",
        edge_ids: ["e5", "e6"],
        token_ring: ["0xweth", "0xdead", "0xweth"],
        venue_path: [
          ["execution:0xdf791e50:abi-ccc:call", "0xpool_noisy_synth"],
          ["execution:0x022c0d9f:abi-bbb:call", "0xpool_shallow_v2"],
        ],
        flash_token: "0xweth",
      }),
      // Block 99 (outside formal window -> ignored)
      JSON.stringify({
        type: "block_scan_enumeration_solver",
        catalog_epoch: 1,
        source_block: 99,
        pass_outcome: "ran",
        enumeration: [2],
        planner: [2],
        solver: [2],
      }),
      // Block 100: 3 coarse enumerated, 2 sent to solver (ref 1 succeeds + pos EV, ref 2 reverts)
      JSON.stringify({
        type: "block_scan_enumeration_solver",
        catalog_epoch: 1,
        source_block: 100,
        pass_outcome: "ran",
        enumeration: [1, 2, 3],
        planner: [1, 2],
        solver: [1, 2],
      }),
      // Block 101: 2 sent to solver (both ref 2 and ref 3 fail -> pure noise block)
      JSON.stringify({
        type: "block_scan_enumeration_solver",
        catalog_epoch: 1,
        source_block: 101,
        pass_outcome: "degraded",
        enumeration: [2, 3],
        planner: [2, 3],
        solver: [2, 3],
      }),
      // Block 101 superseded duplicate / stale pass on block 101 or within window
      JSON.stringify({
        type: "block_scan_enumeration_solver",
        catalog_epoch: 1,
        source_block: 101,
        pass_outcome: "stale_state",
        enumeration: [1],
        planner: [1],
        solver: [1],
      }),
    ];
    writeFileSync(join(outDir, "routes.jsonl"), routesLines.join("\n") + "\n");

    const eventLines = [
      JSON.stringify({
        type: "block_scan_result",
        source_block: 100,
        startup_warm: false,
        outcome: "ran",
        candidates: 2,
      }),
      JSON.stringify({
        type: "simulation_result",
        source_block: 100,
        route_id: "0xroute1",
        ok: true,
        simulated_profit: "50000000000000000", // 0.05 ETH
      }),
      JSON.stringify({
        type: "pipeline_dropped",
        source_block: 100,
        route_id: "0xroute1",
        stage: "submit_gate",
        reason: "blockscan_submit_disabled",
      }),
      JSON.stringify({
        type: "pipeline_dropped",
        source_block: 101,
        route_id: "0xroute2",
        stage: "enumeration",
        reason: "sim_revert_seen_this_live",
      }),
      JSON.stringify({
        type: "block_scan_result",
        source_block: 101,
        startup_warm: false,
        outcome: "degraded",
        candidates: 2,
      }),
    ];
    writeFileSync(join(outDir, "events.jsonl"), eventLines.join("\n") + "\n");

    const liveLogLines = [
      `[searcher/sim-amount] ${JSON.stringify({ type: "amount_search", status: "complete", sourceBlock: 100 })}`,
      `[searcher/sim-amount] ${JSON.stringify({ type: "amount_search", status: "p-nonpositive", sourceBlock: 100 })}`,
      `[searcher/sim-amount] ${JSON.stringify({ type: "p_revert_recorded", sourceBlock: 100, routeId: "0xroute2" })}`,
      `[searcher/blockscan-pool-revert] ${JSON.stringify({ sourceBlock: 100, target: "0xpool_noisy_synth", policy: "p-revert-failed-hop-any-cause" })}`,
      `[searcher/sim-amount] ${JSON.stringify({ type: "amount_search", status: "p-nonpositive", sourceBlock: 101 })}`,
      `[searcher/sim-amount] ${JSON.stringify({ type: "amount_search", status: "p-nonpositive", sourceBlock: 101 })}`,
      `[searcher/sim-amount] ${JSON.stringify({ type: "p_revert_recorded", sourceBlock: 101, routeId: "0xroute3" })}`,
    ];
    writeFileSync(join(dir, "live.log"), liveLogLines.join("\n") + "\n");

    const report = await analyzeLiveEnumerationNoise({ runDir: dir, label: "test-run" });
    assert.equal(report.window.source, "terminal.json");
    assert.equal(report.window.fromBlock, 100);
    assert.equal(report.window.toBlock, 101);
    assert.equal(report.blocks.completedPasses, 2);
    assert.equal(report.blocks.supersededPasses, 1);
    assert.equal(report.blocks.blocksWithSolverCandidates, 2);
    assert.equal(report.blocks.blocksWithSimPositive, 1);
    assert.equal(report.blocks.blocksWithPositiveEv, 1);
    assert.equal(report.blocks.blocksPureNoise, 1);

    // 4 solver evaluated total: 1 sim positive (0xroute1 on 100), 3 noise (0xroute2 on 100, 0xroute2 & 0xroute3 on 101)
    assert.equal(report.funnel.coarseEnumerated, 5);
    assert.equal(report.funnel.solverEvaluated, 4);
    assert.equal(report.funnel.simPositiveCount, 1);
    assert.equal(report.funnel.noiseCount, 3);
    assert.equal(report.funnel.noiseRatePct, 75);
    assert.equal(report.funnel.signalRatePct, 25);
    assert.equal(report.funnel.simPositiveEvCount, 1);
    assert.equal(report.funnel.preFilteredKnownReverts, 1);
    assert.equal(report.profit.maxSimulatedProfitEth, 0.05);
    assert.equal(report.pRevertRecordedCount, 2);
    assert.equal(report.solverStatuses["complete"], 1);
    assert.equal(report.solverStatuses["p-nonpositive"], 3);

    // 0xdf791e50 participated in all 3 noise routes (100% of noise!)
    const dfRow = report.selectorNoise.find(r => r.selector === "0xdf791e50");
    assert(dfRow);
    assert.equal(dfRow.evaluatedRoutes, 3);
    assert.equal(dfRow.noiseRoutes, 3);
    assert.equal(dfRow.selectorNoiseRatePct, 100);
    assert.equal(dfRow.shareOfTotalNoisePct, 100);

    assert.equal(report.topAttributedRevertPools.length, 1);
    assert.equal(report.topAttributedRevertPools[0]!.poolAddress, "0xpool_noisy_synth");
    assert.equal(report.topAttributedRevertPools[0]!.count, 1);

    const md = formatLiveEnumerationNoiseMarkdown([report]);
    assert(md.includes("75.00%"));
    assert(md.includes("0xdf791e50"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("analyzeLiveEnumerationNoise counts fast-skipped below-EV and 1P seed-pruned routes as sim-positive and separates unsimulated solver failures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "live-noise-fastskip-"));
  try {
    // Root-level layout (like unified-acceptance-dryrun.mjs)
    const routesLines = [
      JSON.stringify({
        type: "block_scan_route_catalog",
        schema_version: 2,
        catalog_epoch: 1,
        route_ref: 1,
        route_id: "0xroute_final_pos",
        edge_ids: ["e1", "e2"],
        token_ring: ["0xweth", "0xusdc", "0xweth"],
        venue_path: [["execution:0x128acb08:abi:call", "0xp1"]],
        flash_token: "0xweth",
      }),
      JSON.stringify({
        type: "block_scan_route_catalog",
        schema_version: 2,
        catalog_epoch: 1,
        route_ref: 2,
        route_id: "0xroute_fastskip_pos",
        edge_ids: ["e3", "e4"],
        token_ring: ["0xweth", "0xdai", "0xweth"],
        venue_path: [["execution:0x128acb08:abi:call", "0xp2"]],
        flash_token: "0xweth",
      }),
      JSON.stringify({
        type: "block_scan_route_catalog",
        schema_version: 2,
        catalog_epoch: 1,
        route_ref: 3,
        route_id: "0xroute_seed_pruned",
        edge_ids: ["e5", "e6"],
        token_ring: ["0xweth", "0xusdt", "0xweth"],
        venue_path: [["execution:0x022c0d9f:abi:call", "0xp3"]],
        flash_token: "0xweth",
      }),
      JSON.stringify({
        type: "block_scan_route_catalog",
        schema_version: 2,
        catalog_epoch: 1,
        route_ref: 4,
        route_id: "0xroute_econ_noise",
        edge_ids: ["e7", "e8"],
        token_ring: ["0xweth", "0xsohm", "0xweth"],
        venue_path: [["execution:0xd5bcb9b5:abi:call", "0xp4"]],
        flash_token: "0xweth",
      }),
      JSON.stringify({
        type: "block_scan_route_catalog",
        schema_version: 2,
        catalog_epoch: 1,
        route_ref: 5,
        route_id: "0xroute_shell_fail",
        edge_ids: ["e9", "e10"],
        token_ring: ["0xweth", "0xmeta", "0xweth"],
        venue_path: [["execution:0xa6417ed6:abi:call", "0xp5"]],
        flash_token: "0xweth",
      }),
      JSON.stringify({
        type: "block_scan_enumeration_solver",
        catalog_epoch: 1,
        source_block: 200,
        pass_outcome: "ran",
        enumeration: [1, 2, 3, 4, 5],
        planner: [1, 2, 3, 4, 5],
        solver: [1, 2, 3, 4, 5],
      }),
    ];
    writeFileSync(join(dir, "routes.jsonl"), routesLines.join("\n") + "\n");

    const eventLines = [
      JSON.stringify({
        type: "block_scan_result",
        source_block: 200,
        startup_warm: false,
        outcome: "ran",
        candidates: 5,
      }),
      JSON.stringify({
        type: "simulation_result",
        source_block: 200,
        route_id: "0xroute_final_pos",
        ok: true,
        simulated_profit: "100000000000000000", // 0.1 ETH
      }),
      JSON.stringify({
        type: "pipeline_dropped",
        source_block: 200,
        route_id: "0xroute_final_pos",
        stage: "submit_gate",
        reason: "blockscan_submit_disabled",
      }),
      // Fast-skipped below_ev_gate: Solver eth_simulateV1 succeeded > 0, no 2nd-pass simulation_result emitted
      JSON.stringify({
        type: "pipeline_dropped",
        source_block: 200,
        route_id: "0xroute_fastskip_pos",
        stage: "submit_gate",
        reason: "below_ev_gate",
      }),
    ];
    writeFileSync(join(dir, "events.jsonl"), eventLines.join("\n") + "\n");

    const solverInputsLines = [
      JSON.stringify({
        source_block: 200,
        route_id: "0xroute_final_pos",
        quote_profit: "100000000000000000",
      }),
      JSON.stringify({
        source_block: 200,
        route_id: "0xroute_fastskip_pos",
        quote_profit: "30000000000000", // 0.00003 ETH gross > 0
      }),
    ];
    writeFileSync(join(dir, "solver-inputs.jsonl"), solverInputsLines.join("\n") + "\n");

    const liveLogLines = [
      `[searcher/sim-amount] ${JSON.stringify({ type: "amount_search", status: "complete", sourceBlock: 200, workerIndex: 0 })}`,
      `[searcher/solver-route-timing] ${JSON.stringify({ sourceBlock: 200, solverIndex: 0, outcome: "completed", positiveCandidates: 1 })}`,
      `[searcher/sim-amount] ${JSON.stringify({ type: "amount_search", status: "complete", sourceBlock: 200, workerIndex: 1 })}`,
      `[searcher/solver-route-timing] ${JSON.stringify({ sourceBlock: 200, solverIndex: 1, outcome: "completed", positiveCandidates: 1 })}`,
      `[searcher/sim-amount] ${JSON.stringify({ type: "amount_search", status: "seed-pruned", sourceBlock: 200, workerIndex: 2 })}`,
      `[searcher/solver-route-timing] ${JSON.stringify({ sourceBlock: 200, solverIndex: 2, outcome: "no_opportunity", positiveCandidates: 0 })}`,
      `[searcher/sim-amount] ${JSON.stringify({ type: "amount_search", status: "p-nonpositive", sourceBlock: 200, workerIndex: 3 })}`,
      `[searcher/solver-route-timing] ${JSON.stringify({ sourceBlock: 200, solverIndex: 3, outcome: "no_opportunity", positiveCandidates: 0 })}`,
      `[searcher/blockscan-family] block=200 solve_failed ring=0xweth->0xmeta error=logical route shell mismatch`,
      `[searcher/solver-route-timing] ${JSON.stringify({ sourceBlock: 200, solverIndex: 4, outcome: "failed", aborted: false, positiveCandidates: 0 })}`,
    ];
    writeFileSync(join(dir, "live.log"), liveLogLines.join("\n") + "\n");

    const report = await analyzeLiveEnumerationNoise({ runDir: dir, label: "fastskip-run" });
    assert.equal(report.funnel.solverEvaluated, 5);
    assert.equal(report.funnel.solverFailedNotSimulatedCount, 1);
    assert.equal(report.funnel.simulatedEvaluatedCount, 4);
    assert.equal(report.funnel.simPositiveCount, 3);
    assert.equal(report.funnel.simFinalPositiveCount, 1);
    assert.equal(report.funnel.simFastSkippedBelowEvCount, 1);
    assert.equal(report.funnel.simSeedPrunedPositiveCount, 1);
    assert.equal(report.funnel.economicNonPositiveCount, 1);
    assert.equal(report.funnel.economicNoiseRatePct, 25); // 1 / 4 simulated
    assert.equal(report.funnel.simulatedSignalRatePct, 75); // 3 / 4 simulated
    assert.equal(report.funnel.simPositiveEvCount, 1);
    assert.equal(report.funnel.simBelowEvGateCount, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
