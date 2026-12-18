import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { ethers } from "ethers";
import {
  concatBytes, encodeAssertBalanceGte, encodeCall, encodeDynCallV4, encodeDynConstV4,
  encodeProfitDeltaGuardV4, encodeTrySubscriptsV4, V4_DYN_PATCH_1,
} from "../../encoder.js";
import {
  buildOptimalWethSweepCalldata, buildWethProfitGuardCalldata,
  supportsBotVmNativeCoinbaseSweep, supportsBotVmV3FastOpcodes, supportsBotVmV4DynamicOpcodes,
} from "../../shared/coinbase-bribe.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildExecuteCalldata, buildRawExecuteCalldata, canUseRawExecuteCalldata,
  loadBotVmV4RuntimeCode, supportsBotVmV4TrySubscripts,
} from "../../shared/executor/botvm-executor.js";

const owner = "0x1000000000000000000000000000000000000001";
const executor = "0x1000000000000000000000000000000000000002";
const token = ADDR.WETH;
// Test ledger. A 32-byte call credits slot 0. WETH withdraw debits and sends ETH.
const ledger = "0x36602014601d575f3560e01c632e1a7d4d14602657"
  + "5f545f5260205ff3" // balanceOf
  + "5b5f355f54015f5500" // credit
  + "5b6004355f54035f555f5f5f5f600435335af15f5260205ff3"; // withdraw
const balanceOf = new ethers.Interface(["function balanceOf(address) view returns (uint256)"])
  .encodeFunctionData("balanceOf", [executor]);
const credit = (n: number) => encodeCall(token, ethers.getBytes(ethers.toBeHex(n, 32)));
const group = (script: Uint8Array, gasLimit = 100_000) => ({ script, gasLimit });
const win = group(credit(1));
// A write before the revert must disappear along with the rest of this group.
const lose = group(concatBytes(credit(7), encodeAssertBalanceGte(token, 10_000n)));

test("V4 TRY_SUBSCRIPT encoding rejects empty groups and invalid gas caps", () => {
  assert.throws(() => encodeTrySubscriptsV4(token, 1n, []));
  assert.throws(() => encodeTrySubscriptsV4(token, 0n, [win]));
  assert.throws(() => encodeTrySubscriptsV4(token, 1n, [group(new Uint8Array())]));
  for (const limit of [0, -1, 0.5, 0x1000000]) {
    assert.throws(() => encodeTrySubscriptsV4(token, 1n, [group(win.script, limit)]));
  }
});

test("V4 isolated groups execute in order under one aggregate guard", { timeout: 20_000 }, async (t) => {
  const vm = loadBotVmV4RuntimeCode(owner);
  assert(supportsBotVmV4TrySubscripts(vm.code), "rebuild with node scripts/assemble-botvm-v4.mjs");
  assert(supportsBotVmV4DynamicOpcodes(vm.code));
  assert((vm.code.length - 2) / 2 <= 24_000);
  const child = spawn("anvil", ["--host", "127.0.0.1", "--port", "0", "--accounts", "0", "--hardfork", "cancun"]);
  t.after(async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const done = once(child, "exit");
      child.kill("SIGTERM");
      await done;
    }
  });
  const port = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Anvil exited before startup")));
    let output = "";
    child.stdout.on("data", (b) => {
      output += b.toString();
      const match = output.match(/Listening on 127\.0\.0\.1:(\d+)/);
      if (match) resolve(Number(match[1]));
    });
  });
  const simulate = async (data: string, from = owner) => {
    const resp = await fetch(`http://127.0.0.1:${port}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: 1, jsonrpc: "2.0", method: "eth_simulateV1",
        params: [{
          validation: false, traceTransfers: false,
          blockStateCalls: [{
            stateOverrides: { [executor]: { code: vm.code }, [token]: { code: ledger, balance: "0x1000" } },
            calls: [
              { from, to: executor, data, gas: "0xffffff" },
              { from, to: token, data: balanceOf, gas: "0x20000" },
            ],
          }],
        }, "latest"],
      }),
    });
    const body = await resp.json() as {
      error?: { message: string };
      result: { calls: { status: string; returnData: string }[] }[];
    };
    assert.ifError(body.error);
    const [tx, read] = body.result[0]!.calls;
    assert.equal(read!.status, "0x1");
    return [tx!.status === "0x1", Number(BigInt(read!.returnData))];
  };
  const pack = (groups: ReturnType<typeof group>[], floor = 1n) => encodeTrySubscriptsV4(token, floor, groups);
  await t.test("all 32 groups, and failure first, middle or last", async () => {
    for (const failAt of [-1, 0, 15, 31]) {
      const input = pack(Array.from({ length: 32 }, (_, i) => i === failAt ? lose : win));
      const expected = [true, failAt < 0 ? 32 : 31];
      assert.deepEqual(await simulate(buildRawExecuteCalldata(input)), expected);
      assert.deepEqual(await simulate(buildExecuteCalldata(input)), expected);
    }
  });
  await t.test("a group exhausting its own gas does not skip the next group", async () => {
    const input = pack([win, group(credit(7), 1), group(credit(3))]);
    assert.deepEqual(await simulate(buildRawExecuteCalldata(input)), [true, 4]);
  });
  await t.test("WETH payment wrappers enforce the aggregate after a partial failure", async () => {
    const executeCalldataHex = buildRawExecuteCalldata(pack([win, lose, win]));
    for (const grossProfitWeth of [2n, 3n]) {
      const enough = grossProfitWeth === 2n;
      const params = { executeCalldataHex, grossProfitWeth, bribeWei: 1n, preWethBalance: 0n, useRawEntry: true };
      const priority = buildWethProfitGuardCalldata({ ...params, minProfitWeth: grossProfitWeth });
      assert.deepEqual(await simulate(priority.calldataHex), [enough, enough ? 2 : 0]);
      for (const fast of [true, false]) {
        const wrapped = buildOptimalWethSweepCalldata({
          ...params, botvmAddress: executor, ownerAddress: owner,
          nativeSweepSupported: supportsBotVmNativeCoinbaseSweep(vm.code),
          fastV3SweepSupported: fast && supportsBotVmV3FastOpcodes(vm.code),
        });
        assert.equal(wrapped.mode, fast ? "v3-fast-0x12" : "v2-native-0x10");
        assert.deepEqual(await simulate(wrapped.calldataHex), [enough, 0]);
      }
    }
  });
  await t.test("successful groups share balances but do not share the dynamic amount", async () => {
    const dyn = encodeDynCallV4({ flags: V4_DYN_PATCH_1, target: token, payload: new Uint8Array(32) });
    const first = group(concatBytes(credit(1), encodeDynConstV4(7n)));
    const last = group(concatBytes(encodeAssertBalanceGte(token, 1n), credit(3)));
    const input = pack([first, group(dyn), last]);
    assert.deepEqual(await simulate(buildRawExecuteCalldata(input)), [true, 4]);
  });
  await t.test("all failures, insufficient aggregate profit and ordinary strict CALL still roll back", async () => {
    const nested = new ethers.Interface(["function execSubscript(bytes)"]);
    const strictCall = encodeCall(executor, ethers.getBytes(nested.encodeFunctionData("execSubscript", [lose.script])));
    const strict = encodeProfitDeltaGuardV4(token, 1n, concatBytes(credit(1), strictCall, credit(1)));
    for (const input of [pack([lose, lose]), pack([win, lose], 2n), strict]) {
      assert.deepEqual(await simulate(buildExecuteCalldata(input)), [false, 0]);
    }
  });
  await t.test("no unguarded execution, non-owner entry or truncated group list", async () => {
    const input = pack([win, win]);
    assert.deepEqual(await simulate(buildExecuteCalldata(input), token), [false, 0]);
    assert.deepEqual(await simulate(buildExecuteCalldata(input.subarray(33))), [false, 0]);
    const truncated = input.subarray(0, input.length - 1);
    assert(!canUseRawExecuteCalldata(truncated));
    assert.deepEqual(await simulate(buildExecuteCalldata(truncated)), [false, 0]);
  });
});
