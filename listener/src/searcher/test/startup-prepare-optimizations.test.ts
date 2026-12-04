import assert from "node:assert/strict";
import test from "node:test";
import { Interface, ZeroAddress, getAddress } from "ethers";
import {
  FAST_TOTAL_SUPPLY_CALLDATA,
  fastBalanceOfCalldata,
  fastGetAddress,
  fastLowerAddress,
  fastSameAddress,
  isZeroAddressString,
} from "../venues/address-fast.js";
import { encodeDeclarativeCall } from "../venues/declarative-call-codec.js";
import { isImmutableTopologyStaticCall } from "../venues/declarative-immutable-topology.js";
import { buildDeclarativeRuntimeLeg } from "../venues/declarative-execution.js";
import { compileDeclarativeValues } from "../venues/declarative-values.js";

test("address-fast matches ethers.getAddress across valid, mixed-case, zero and invalid inputs", () => {
  const wethLower = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const wethCheck = getAddress(wethLower);
  const wethUpper = `0x${wethLower.slice(2).toUpperCase()}`;
  const badMixed = "0xC02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"; // wrong EIP-55 checksum

  assert.equal(fastGetAddress(wethLower), wethCheck);
  assert.equal(fastGetAddress(wethCheck), wethCheck);
  assert.equal(fastGetAddress(wethUpper), wethCheck);
  assert.equal(fastLowerAddress(wethLower), wethLower);
  assert.equal(fastLowerAddress(wethCheck), wethLower);
  assert.equal(fastLowerAddress(wethUpper), wethLower);
  assert.equal(fastSameAddress(wethLower, wethCheck), true);
  assert.equal(fastSameAddress(wethUpper, wethLower), true);
  assert.equal(fastSameAddress(wethLower, ZeroAddress), false);

  assert.equal(isZeroAddressString(ZeroAddress), true);
  assert.equal(isZeroAddressString(wethLower), false);
  assert.equal(isZeroAddressString("0x0000"), false);
  assert.equal(isZeroAddressString(null), false);

  assert.throws(() => fastGetAddress(badMixed), /bad address checksum/i);
  assert.throws(() => fastLowerAddress(badMixed), /bad address checksum/i);
  assert.throws(() => fastGetAddress("0x1234"), /invalid address/i);
  assert.throws(() => fastLowerAddress("not-an-address"), /invalid address/i);

  const erc20 = new Interface([
    "function balanceOf(address) view returns(uint256)",
    "function totalSupply() view returns(uint256)",
  ]);
  assert.equal(fastBalanceOfCalldata(wethCheck), erc20.encodeFunctionData("balanceOf", [wethCheck]));
  assert.equal(fastBalanceOfCalldata(wethLower), erc20.encodeFunctionData("balanceOf", [wethLower]));
  assert.equal(FAST_TOTAL_SUPPLY_CALLDATA, erc20.encodeFunctionData("totalSupply", []));
});

test("encodeDeclarativeCall fast path matches ethers Interface byte-for-byte with runtime patches", () => {
  const token = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
  const recipient = "0x1111111111111111111111111111111111111111";

  const cases: readonly {
    sig: string;
    args: readonly unknown[];
    placeholderArgs: readonly unknown[];
    expectedPatches: readonly { offset: number; reference: string; signed?: true; bits?: number }[];
  }[] = [
    {
      sig: "function swap(uint256,uint256,address,bytes)",
      args: [0n, { runtime: "amountOut" }, recipient, "0x"],
      placeholderArgs: [0n, 0n, recipient, "0x"],
      expectedPatches: [{ offset: 36, reference: "amountOut" }],
    },
    {
      sig: "function swap(address,bool,int256,uint160,bytes)",
      args: [recipient, true, { runtime: "signedIn" }, 4295128740n, "0xdeadbeef"],
      placeholderArgs: [recipient, true, 0n, 4295128740n, "0xdeadbeef"],
      expectedPatches: [{ offset: 68, reference: "signedIn", signed: true }],
    },
    {
      sig: "function exchange(int128,int128,uint256,uint256)",
      args: [0, 1, { runtime: "amountIn" }, 1n],
      placeholderArgs: [0, 1, 0n, 1n],
      expectedPatches: [{ offset: 68, reference: "amountIn" }],
    },
    {
      sig: "function swapChecked(int24,uint128,bytes32,bool)",
      args: [-60, { runtime: "x" }, `0x${"ab".repeat(32)}`, 1n],
      placeholderArgs: [-60, 0n, `0x${"ab".repeat(32)}`, true],
      expectedPatches: [{ offset: 36, reference: "x", bits: 128 }],
    },
    {
      sig: "function getReserves() view returns (uint112,uint112,uint32)",
      args: [],
      placeholderArgs: [],
      expectedPatches: [],
    },
    {
      sig: "function unlock(bytes)",
      args: [new Uint8Array([1, 2, 3, 4, 5])],
      placeholderArgs: [new Uint8Array([1, 2, 3, 4, 5])],
      expectedPatches: [],
    },
  ];

  for (const c of cases) {
    const abi = new Interface([c.sig]);
    const expectedData = abi.encodeFunctionData(abi.fragments[0]!.format("sighash"), c.placeholderArgs);
    const actual = encodeDeclarativeCall(c.sig, c.args, { checkedIntegers: true });
    assert.equal(actual.data, expectedData, `data mismatch for ${c.sig}`);
    assert.deepEqual(actual.patches, c.expectedPatches, `patches mismatch for ${c.sig}`);
  }

  // Bad checksum address must still fail closed.
  assert.throws(
    () => encodeDeclarativeCall("function transfer(address,uint256)", ["0xC02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", 1n]),
    /bad address checksum/i,
  );
  // Out-of-range bigint bool must still throw the exact error.
  assert.throws(
    () => encodeDeclarativeCall("function flag(bool)", [2n]),
    /declared bool value out of range/,
  );
  // Out-of-range uint8 must still reject cleanly via fallback.
  assert.throws(
    () => encodeDeclarativeCall("function small(uint8)", [256n]),
  );
  // Valid checksum token passes cleanly.
  const okTransfer = encodeDeclarativeCall("function transfer(address,uint256)", [token, { runtime: "amountIn" }]);
  assert.equal(okTransfer.patches.length, 1);
});

test("isImmutableTopologyStaticCall rejects non-immutable view getters without losing Curve/MetaRegistry matches", () => {
  const pool = "0x1111111111111111111111111111111111111111";
  const other = "0x2222222222222222222222222222222222222222";
  const metaRegistry = "0xf98b45fa17de75fb1ad0e7afd971b0ca00e379fc";

  assert.equal(isImmutableTopologyStaticCall(pool, pool, "function getReserves() view returns (uint112,uint112,uint32)"), false);
  assert.equal(isImmutableTopologyStaticCall(pool, pool, "function coins(uint256) view returns (address)"), true);
  assert.equal(isImmutableTopologyStaticCall(other, pool, "function coins(uint256) view returns (address)"), false);
  assert.equal(isImmutableTopologyStaticCall(metaRegistry, pool, "function get_underlying_coins(address) view returns (address[8])"), true);
  assert.equal(isImmutableTopologyStaticCall(pool, pool, "function coins(uint256) returns (address)"), false);
});

test("buildDeclarativeRuntimeLeg produces identical bytecode across repeated frozen-definition compilations", () => {
  const executor = "0x1111111111111111111111111111111111111111";
  const pool = "0x2222222222222222222222222222222222222222";
  const tokenIn = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const tokenOut = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const values = compileDeclarativeValues({ abi: {}, constants: {}, expressions: {}, programs: {} });
  const execution = Object.freeze({
    version: 2 as const,
    settlement: Object.freeze({ directOutput: true }),
    protectedAddresses: Object.freeze(["$target", "$route.tokenIn", "$route.tokenOut"]),
    requireCanonicalSource: true,
    steps: Object.freeze([
      Object.freeze({
        id: "pay",
        call: Object.freeze({
          target: "$route.tokenIn",
          signature: "function transfer(address,uint256) returns(bool)",
          args: Object.freeze(["$target", Object.freeze({ runtime: "amountIn" })]),
        }),
      }),
      Object.freeze({
        id: "swap",
        call: Object.freeze({
          target: "$target",
          signature: "function swap(uint256,uint256,address,bytes)",
          args: Object.freeze([0n, Object.freeze({ runtime: "amountIn" }), "$recipient", "0x"]),
        }),
      }),
    ]),
    effects: Object.freeze([
      Object.freeze({ kind: "debit", token: "$route.tokenIn", account: "$executor", equals: Object.freeze({ runtime: "amountIn" }) }),
      Object.freeze({ kind: "credit", token: "$route.tokenOut", account: "$recipient", minimum: "$minAmountOut" }),
    ]),
  });
  const input = {
    source: { number: 1, hash: `0x${"aa".repeat(32)}`, generation: 1 },
    executor,
    target: pool,
    route: { adapterId: "test:call", target: pool, tokenIn, tokenOut },
    descriptor: { target: pool },
  };
  const first = buildDeclarativeRuntimeLeg(execution, input, values);
  const second = buildDeclarativeRuntimeLeg(execution, input, values);
  assert(first && second);
  assert.deepEqual(first, second);
});
