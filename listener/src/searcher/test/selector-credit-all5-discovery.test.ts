import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Interface, id } from 'ethers';
import { discoverFamilyEventEdges } from '../../../../scripts/selector-family-event-discovery.mjs';
import { composeFamilyObservations } from '../../../../scripts/selector-family-discovery-compose.mjs';
import { familyDiscoveryCatalogFromEntries } from '../../../../scripts/selector-family-discovery-sql.mjs';
import { discover as fluidT2Discover } from '../venues/selector-native/selector-10259f26-family/discover.mjs';
import { discover as aaveSupplyDiscover } from '../venues/selector-native/selector-617ba037-family/discover.mjs';
import { discover as aaveBorrowDiscover } from '../venues/selector-native/selector-a415bcad-family/discover.mjs';
import { discover as morphoBorrowDiscover } from '../venues/selector-native/selector-50d8cd4b-family/discover.mjs';
import { discover as cometSupplyDiscover } from '../venues/selector-native/selector-f2b9fdb8-family/discover.mjs';
import { discover as cometWithdrawToDiscover } from '../venues/selector-native/selector-c3b35a7e-family/discover.mjs';
import { discover as cometBorrowDiscover } from '../venues/selector-native/selector-f3fef3a3-family/discover.mjs';
import { discover as erc4626DepositDiscover } from '../venues/selector-native/selector-6e553f65-family/discover.mjs';
import { discover as eulerBorrowDiscover } from '../venues/selector-native/selector-4b3fd148-family/discover.mjs';
import { discover as siloBorrowDiscover } from '../venues/selector-native/selector-4b8a3529-family/discover.mjs';

const SELECTORS = [
  '0x10259f26',
  '0x617ba037',
  '0xa415bcad',
  '0x50d8cd4b',
  '0xf2b9fdb8',
  '0xc3b35a7e',
  '0xf3fef3a3',
  '0x6e553f65',
  '0x4b3fd148',
  '0x4b8a3529',
];

const catalog = familyDiscoveryCatalogFromEntries(
  SELECTORS.map((selector) => ({ selector })),
  (selector) => new URL(`../venues/selector-native/selector-${selector.slice(2)}-family/`, import.meta.url),
);

const rules = {
  ...catalog.rules,
  ...Object.fromEntries(
    SELECTORS.map((s) => [
      s,
      JSON.parse(readFileSync(new URL(`../venues/selector-native/selector-${s.slice(2)}-family/edge-discovery.json`, import.meta.url), 'utf8')),
    ]),
  ),
};

const modules = {
  '0x10259f26': fluidT2Discover,
  '0x617ba037': aaveSupplyDiscover,
  '0xa415bcad': aaveBorrowDiscover,
  '0x50d8cd4b': morphoBorrowDiscover,
  '0xf2b9fdb8': cometSupplyDiscover,
  '0xc3b35a7e': cometWithdrawToDiscover,
  '0xf3fef3a3': cometBorrowDiscover,
  '0x6e553f65': erc4626DepositDiscover,
  '0x4b3fd148': eulerBorrowDiscover,
  '0x4b8a3529': siloBorrowDiscover,
};

const A = (n) => '0x' + n.toString(16).padStart(40, '0');
const pad32 = (addr) => '0x000000000000000000000000' + addr.slice(2).toLowerCase();
const ZERO = A(0);
const PAYER = A(1);
const ROUTER = A(2);
const VAULT_OR_POOL = A(3);
const COL_VAULT = A(4);
const COL_TOKEN = A(5);
const DEBT_TOKEN = A(6);
const ACTOR = A(7);
const OTHER_ACTOR = A(8);
const A_TOKEN = A(9);
const ORACLE = A(10);
const IRM = A(11);
const FLUID_LIQUIDITY = '0x52aa899454998be5b000ad077a46bbe360f4e497';
const MARKET_ID = '0x' + 'ab'.repeat(32);

const abi = new Interface([
  'function operate(uint256 nftId,int256 newCol0,int256 newCol1,int256 colMsgValue,int256 newDebt,address to) returns (uint256,int256,int256)',
  'function supply(address asset,uint256 amount,address onBehalfOf,uint16 referralCode)',
  'function borrow(address asset,uint256 amount,uint256 interestRateMode,uint16 referralCode,address onBehalfOf)',
  'function supplyCollateral((address loanToken,address collateralToken,address oracle,address irm,uint256 lltv) marketParams,uint256 assets,address onBehalf,bytes data)',
  'function borrow((address loanToken,address collateralToken,address oracle,address irm,uint256 lltv) marketParams,uint256 assets,uint256 shares,address onBehalf,address receiver) returns (uint256,uint256)',
  'function supply(address asset,uint256 amount)',
  'function supplyTo(address dst,address asset,uint256 amount)',
  'function withdraw(address asset,uint256 amount)',
  'function withdrawTo(address to,address asset,uint256 amount)',
  'function deposit(uint256 assets,address receiver) returns (uint256)',
  'function borrow(uint256 assets,address receiver) returns (uint256)',
  'function deposit(address asset,uint256 amount,bool collateralOnly) returns (uint256,uint256)',
  'function borrow(address asset,uint256 amount) returns (uint256,uint256)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
  'event LogOperate(address indexed user,address indexed token,int256 supplyAmount,int256 borrowAmount,address withdrawTo,address borrowTo,uint256 totalAmounts,uint256 exchangePricesAndConfig)',
  'event Supply(address indexed reserve,address user,address indexed onBehalfOf,uint256 amount,uint16 indexed referralCode)',
  'event Borrow(address indexed reserve,address user,address indexed onBehalfOf,uint256 amount,uint8 interestRateMode,uint256 borrowRate,uint16 indexed referralCode)',
  'event Mint(address indexed caller,address indexed onBehalfOf,uint256 value,uint256 balanceIncrease,uint256 index)',
  'event SupplyCollateral(bytes32 indexed id,address indexed caller,address indexed onBehalf,uint256 assets)',
  'event Borrow(bytes32 indexed id,address caller,address indexed onBehalf,address indexed receiver,uint256 assets,uint256 shares)',
  'event Supply(address indexed from,address indexed dst,uint256 amount)',
  'event SupplyCollateral(address indexed from,address indexed dst,address indexed asset,uint256 amount)',
  'event Withdraw(address indexed src,address indexed to,uint256 amount)',
  'event Deposit(address indexed sender,address indexed owner,uint256 assets,uint256 shares)',
  'event Borrow(address indexed account,uint256 assets)',
  'event Deposit(address indexed asset,address indexed depositor,uint256 amount,bool collateralOnly)',
  'event Borrow(address indexed asset,address indexed user,uint256 amount)',
]);

const f = (path, sender, target, input, kind = 'call') => ({ path, ok: true, kind, sender, target, input, value: '0', output: null });
const log = (idx, emitter, sig, args) => ({ idx, emitter, ...abi.encodeEventLog(abi.getEvent(sig), args) });
const runSubset = (sels, frames, logs) =>
  discoverFamilyEventEdges(
    frames,
    logs,
    Object.fromEntries(sels.map((s) => [s, rules[s]])),
    Object.fromEntries(sels.map((s) => [s, modules[s]])),
  );

test('all 8 new selectors & event topics match catalog rules and Solidity signatures', () => {
  assert.equal(abi.getFunction('operate(uint256,int256,int256,int256,int256,address)').selector, '0x10259f26');
  assert.equal(abi.getFunction('borrow(address,uint256,uint256,uint16,address)').selector, '0xa415bcad');
  assert.equal(abi.getFunction('borrow((address,address,address,address,uint256),uint256,uint256,address,address)').selector, '0x50d8cd4b');
  assert.equal(abi.getFunction('supply(address,uint256)').selector, '0xf2b9fdb8');
  assert.equal(abi.getFunction('withdrawTo(address,address,uint256)').selector, '0xc3b35a7e');
  assert.equal(abi.getFunction('withdraw(address,uint256)').selector, '0xf3fef3a3');
  assert.equal(abi.getFunction('borrow(uint256,address)').selector, '0x4b3fd148');
  assert.equal(abi.getFunction('borrow(address,uint256)').selector, '0x4b8a3529');
  assert.ok(catalog.topics.includes(id('Borrow(address,address,address,uint256,uint8,uint256,uint16)')));
  assert.ok(catalog.topics.includes(id('Borrow(bytes32,address,address,address,uint256,uint256)')));
  assert.ok(catalog.topics.includes(id('Supply(address,address,uint256)')));
  assert.ok(catalog.topics.includes(id('Withdraw(address,address,uint256)')));
  assert.ok(catalog.topics.includes(id('Borrow(address,uint256)')));
  assert.ok(catalog.topics.includes(id('Borrow(address,address,uint256)')));
});

test('Fluid T2 (0x10259f26): single-sided col0 or col1 + debt > 0 emits credit edge; two-sided or missing op fails closed', () => {
  const build = (col0, col1, debt = 500n) => ({
    frames: [
      f('', PAYER, ROUTER, '0x12345678'),
      f('0', ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('operate(uint256,int256,int256,int256,int256,address)', [0n, col0, col1, 0n, debt, ACTOR])),
      f('0,0', VAULT_OR_POOL, FLUID_LIQUIDITY, '0xabcdef01'),
      f('0,0,0', FLUID_LIQUIDITY, COL_TOKEN, '0x23b872dd'),
      f('0,0,1', FLUID_LIQUIDITY, DEBT_TOKEN, '0xa9059cbb'),
    ],
    logs: [
      log(10, COL_TOKEN, 'Transfer(address,address,uint256)', [ROUTER, FLUID_LIQUIDITY, col0 > 0n ? col0 : col1]),
      log(11, FLUID_LIQUIDITY, 'LogOperate(address,address,int256,int256,address,address,uint256,uint256)', [VAULT_OR_POOL, COL_TOKEN, col0 > 0n ? col0 : col1, 0n, ZERO, ZERO, 0n, 0n]),
      log(12, DEBT_TOKEN, 'Transfer(address,address,uint256)', [FLUID_LIQUIDITY, ACTOR, debt]),
    ],
  });
  for (const [c0, c1] of [[100n, 0n], [0n, 200n]]) {
    const x = build(c0, c1);
    const out = runSubset(['0x10259f26'], x.frames, x.logs);
    assert.equal(out.length, 1);
    assert.equal(out[0].tokenIn, COL_TOKEN);
    assert.equal(out[0].tokenOut, DEBT_TOKEN);
    assert.equal(out[0].receiptIndices, '11');
  }
  const twoSided = build(100n, 200n);
  assert.deepEqual(runSubset(['0x10259f26'], twoSided.frames, twoSided.logs), []);
  const zeroDebt = build(100n, 0n, 0n);
  assert.deepEqual(runSubset(['0x10259f26'], zeroDebt.frames, zeroDebt.logs), []);
  const noOp = build(100n, 0n);
  noOp.logs.splice(1, 1);
  assert.deepEqual(runSubset(['0x10259f26'], noOp.frames, noOp.logs), []);
});

test('Aave V3 (0x617ba037 + 0xa415bcad): coexists in same tx without collision; mismatched onBehalf or multi-supply fails', () => {
  const mk = (supplyBehalf = ACTOR, rateMode = 2n, extraSupply = false) => {
    const frames = [
      f('', PAYER, ROUTER, '0x11112222'),
      f('0', ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('supply(address,uint256,address,uint16)', [COL_TOKEN, 1000n, supplyBehalf, 0])),
      f('0,0', VAULT_OR_POOL, COL_TOKEN, '0x23b872dd'),
      f('0,1', VAULT_OR_POOL, A_TOKEN, '0x40c10f19'),
    ];
    const logs = [
      log(10, COL_TOKEN, 'Transfer(address,address,uint256)', [ROUTER, A_TOKEN, 1000n]),
      log(11, A_TOKEN, 'Mint(address,address,uint256,uint256,uint256)', [VAULT_OR_POOL, supplyBehalf, 1050n, 50n, 1n]),
      log(12, VAULT_OR_POOL, 'Supply(address,address,address,uint256,uint16)', [COL_TOKEN, ROUTER, supplyBehalf, 1000n, 0]),
    ];
    if (extraSupply) {
      frames.push(
        f('1', ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('supply(address,uint256,address,uint16)', [COL_TOKEN, 2000n, supplyBehalf, 0])),
        f('1,0', VAULT_OR_POOL, COL_TOKEN, '0x23b872dd'),
        f('1,1', VAULT_OR_POOL, A_TOKEN, '0x40c10f19'),
      );
      logs.push(
        log(20, COL_TOKEN, 'Transfer(address,address,uint256)', [ROUTER, A_TOKEN, 2000n]),
        log(21, A_TOKEN, 'Mint(address,address,uint256,uint256,uint256)', [VAULT_OR_POOL, supplyBehalf, 2050n, 50n, 1n]),
        log(22, VAULT_OR_POOL, 'Supply(address,address,address,uint256,uint16)', [COL_TOKEN, ROUTER, supplyBehalf, 2000n, 0]),
      );
    }
    const borrowPath = extraSupply ? '2' : '1';
    frames.push(
      f(borrowPath, ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('borrow(address,uint256,uint256,uint16,address)', [DEBT_TOKEN, 700n, rateMode, 0, ACTOR])),
      f(`${borrowPath},0`, VAULT_OR_POOL, DEBT_TOKEN, '0xa9059cbb'),
    );
    logs.push(log(30, VAULT_OR_POOL, 'Borrow(address,address,address,uint256,uint8,uint256,uint16)', [DEBT_TOKEN, ROUTER, ACTOR, 700n, Number(rateMode), 100n, 0]));
    return { frames, logs };
  };

  const good = mk();
  const both = runSubset(['0x617ba037', '0xa415bcad'], good.frames, good.logs);
  assert.equal(both.filter((r) => r.selector === '0x617ba037').length, 1);
  const credit = both.filter((r) => r.selector === '0xa415bcad');
  assert.equal(credit.length, 1);
  assert.equal(credit[0].tokenIn, COL_TOKEN);
  assert.equal(credit[0].tokenOut, DEBT_TOKEN);
  assert.equal(credit[0].receiptIndices, '30');

  assert.deepEqual(runSubset(['0xa415bcad'], mk(OTHER_ACTOR).frames, mk(OTHER_ACTOR).logs), []);
  assert.deepEqual(runSubset(['0xa415bcad'], mk(ACTOR, 1n).frames, mk(ACTOR, 1n).logs), []);
  assert.deepEqual(runSubset(['0xa415bcad'], mk(ACTOR, 2n, true).frames, mk(ACTOR, 2n, true).logs), []);
});

test('Morpho Blue (0x50d8cd4b): same-tx 1-to-1 supplyCollateral + borrow emits marketId; mismatched onBehalf fails', () => {
  const mp = [DEBT_TOKEN, COL_TOKEN, ORACLE, IRM, 860000000000000000n];
  const mk = (supplyBehalf = ACTOR) => ({
    frames: [
      f('', PAYER, ROUTER, '0x11112222'),
      f('0', ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('supplyCollateral((address,address,address,address,uint256),uint256,address,bytes)', [mp, 1000n, supplyBehalf, '0x'])),
      f('1', ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('borrow((address,address,address,address,uint256),uint256,uint256,address,address)', [mp, 600n, 0n, ACTOR, ACTOR])),
    ],
    logs: [
      log(10, VAULT_OR_POOL, 'SupplyCollateral(bytes32,address,address,uint256)', [MARKET_ID, ROUTER, supplyBehalf, 1000n]),
      log(20, VAULT_OR_POOL, 'Borrow(bytes32,address,address,address,uint256,uint256)', [MARKET_ID, ROUTER, ACTOR, ACTOR, 600n, 600n]),
    ],
  });
  const good = mk();
  const out = runSubset(['0x50d8cd4b'], good.frames, good.logs);
  assert.equal(out.length, 1);
  assert.equal(out[0].poolId, MARKET_ID);
  assert.equal(out[0].tokenIn, COL_TOKEN);
  assert.equal(out[0].tokenOut, DEBT_TOKEN);
  assert.equal(out[0].receiptIndices, '20');
  assert.deepEqual(runSubset(['0x50d8cd4b'], mk(OTHER_ACTOR).frames, mk(OTHER_ACTOR).logs), []);
});

test('Compound V3 (0xf2b9fdb8, 0xc3b35a7e, 0xf3fef3a3): base conversions handle 1-wei rounding; SupplyCollateral ignored by f2b9fdb8 & drives f3fef3a3', () => {
  // Base supply (f2b9fdb8) with 1-wei principal rounding
  const sup = {
    frames: [
      f('', PAYER, ROUTER, '0x11112222'),
      f('0', ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('supply(address,uint256)', [DEBT_TOKEN, 500_000_000n])),
      f('0,0', VAULT_OR_POOL, DEBT_TOKEN, '0x23b872dd'),
    ],
    logs: [
      log(10, DEBT_TOKEN, 'Transfer(address,address,uint256)', [ROUTER, VAULT_OR_POOL, 500_000_000n]),
      log(11, VAULT_OR_POOL, 'Supply(address,address,uint256)', [ROUTER, ROUTER, 500_000_000n]),
      log(12, VAULT_OR_POOL, 'Transfer(address,address,uint256)', [ZERO, ROUTER, 499_999_999n]),
    ],
  };
  const supOut = runSubset(['0xf2b9fdb8', '0xf3fef3a3'], sup.frames, sup.logs);
  assert.equal(supOut.length, 1);
  assert.equal(supOut[0].selector, '0xf2b9fdb8');
  assert.equal(supOut[0].amountReceivedOutRaw, '499999999');

  // Base withdrawTo (c3b35a7e)
  const wdrTo = {
    frames: [
      f('', PAYER, ROUTER, '0x11112222'),
      f('0', ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('withdrawTo(address,address,uint256)', [ACTOR, DEBT_TOKEN, 500_000_000n])),
      f('0,0', VAULT_OR_POOL, DEBT_TOKEN, '0xa9059cbb'),
    ],
    logs: [
      log(10, DEBT_TOKEN, 'Transfer(address,address,uint256)', [VAULT_OR_POOL, ACTOR, 500_000_000n]),
      log(11, VAULT_OR_POOL, 'Withdraw(address,address,uint256)', [ROUTER, ACTOR, 500_000_000n]),
      log(12, VAULT_OR_POOL, 'Transfer(address,address,uint256)', [ROUTER, ZERO, 499_999_999n]),
    ],
  };
  const wdrOut = runSubset(['0xc3b35a7e'], wdrTo.frames, wdrTo.logs);
  assert.equal(wdrOut.length, 1);
  assert.equal(wdrOut[0].tokenIn, VAULT_OR_POOL);
  assert.equal(wdrOut[0].tokenOut, DEBT_TOKEN);

  // Credit via supply(col) + withdraw(base) AND via supplyTo(col) + withdraw(base)
  const mkCredit = (useSupplyTo = false, dstOverride = ROUTER) => ({
    frames: [
      f('', PAYER, ROUTER, '0x11112222'),
      f(
        '0',
        ROUTER,
        VAULT_OR_POOL,
        useSupplyTo
          ? abi.encodeFunctionData('supplyTo(address,address,uint256)', [dstOverride, COL_TOKEN, 1000n])
          : abi.encodeFunctionData('supply(address,uint256)', [COL_TOKEN, 1000n]),
      ),
      f('0,0', VAULT_OR_POOL, COL_TOKEN, '0x23b872dd'),
      f('1', ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('withdraw(address,uint256)', [DEBT_TOKEN, 600n])),
      f('1,0', VAULT_OR_POOL, DEBT_TOKEN, '0xa9059cbb'),
    ],
    logs: [
      log(10, COL_TOKEN, 'Transfer(address,address,uint256)', [ROUTER, VAULT_OR_POOL, 1000n]),
      log(11, VAULT_OR_POOL, 'SupplyCollateral(address,address,address,uint256)', [ROUTER, useSupplyTo ? dstOverride : ROUTER, COL_TOKEN, 1000n]),
      log(20, DEBT_TOKEN, 'Transfer(address,address,uint256)', [VAULT_OR_POOL, ROUTER, 600n]),
      log(21, VAULT_OR_POOL, 'Withdraw(address,address,uint256)', [ROUTER, ROUTER, 600n]),
    ],
  });
  for (const useSupplyTo of [false, true]) {
    const c = mkCredit(useSupplyTo);
    const res = runSubset(['0xf2b9fdb8', '0xf3fef3a3'], c.frames, c.logs);
    assert.equal(res.filter((r) => r.selector === '0xf2b9fdb8').length, 0); // SupplyCollateral must NOT trigger base supply
    const cred = res.filter((r) => r.selector === '0xf3fef3a3');
    assert.equal(cred.length, 1);
    assert.equal(cred[0].poolId, pad32(COL_TOKEN));
    assert.equal(cred[0].tokenIn, COL_TOKEN);
    assert.equal(cred[0].tokenOut, DEBT_TOKEN);
  }
  const badDst = mkCredit(true, OTHER_ACTOR);
  assert.deepEqual(runSubset(['0xf3fef3a3'], badDst.frames, badDst.logs), []);

  // Sibling base-supply (f2b9fdb8) + collateral credit (f3fef3a3) coexist cleanly
  const co = {
    frames: [
      f('', PAYER, ROUTER, '0x11112222'),
      f('0', ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('supply(address,uint256)', [DEBT_TOKEN, 100n])),
      f('0,0', VAULT_OR_POOL, DEBT_TOKEN, '0x23b872dd'),
      f('1', ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('supply(address,uint256)', [COL_TOKEN, 1000n])),
      f('1,0', VAULT_OR_POOL, COL_TOKEN, '0x23b872dd'),
      f('2', ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('withdraw(address,uint256)', [DEBT_TOKEN, 600n])),
      f('2,0', VAULT_OR_POOL, DEBT_TOKEN, '0xa9059cbb'),
    ],
    logs: [
      log(1, DEBT_TOKEN, 'Transfer(address,address,uint256)', [ROUTER, VAULT_OR_POOL, 100n]),
      log(2, VAULT_OR_POOL, 'Supply(address,address,uint256)', [ROUTER, ROUTER, 100n]),
      log(3, VAULT_OR_POOL, 'Transfer(address,address,uint256)', [ZERO, ROUTER, 100n]),
      log(10, COL_TOKEN, 'Transfer(address,address,uint256)', [ROUTER, VAULT_OR_POOL, 1000n]),
      log(11, VAULT_OR_POOL, 'SupplyCollateral(address,address,address,uint256)', [ROUTER, ROUTER, COL_TOKEN, 1000n]),
      log(20, DEBT_TOKEN, 'Transfer(address,address,uint256)', [VAULT_OR_POOL, ROUTER, 600n]),
      log(21, VAULT_OR_POOL, 'Withdraw(address,address,uint256)', [ROUTER, ROUTER, 600n]),
    ],
  };
  const coOut = runSubset(['0xf2b9fdb8', '0xf3fef3a3'], co.frames, co.logs);
  assert.equal(coOut.filter((r) => r.selector === '0xf2b9fdb8').length, 1);
  assert.equal(coOut.filter((r) => r.selector === '0xf3fef3a3').length, 1);
});

test('Euler V2 (0x6e553f65 + 0x4b3fd148): coexists with ERC4626 conversion; emits poolId=colVault', () => {
  const mk = (owner = ACTOR) => ({
    frames: [
      f('', PAYER, ROUTER, '0x11112222'),
      f('0', ROUTER, COL_VAULT, abi.encodeFunctionData('deposit(uint256,address)', [1000n, owner])),
      f('0,0', COL_VAULT, COL_TOKEN, '0x23b872dd'),
      f('1', ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('borrow(uint256,address)', [700n, ACTOR])),
      f('1,0', VAULT_OR_POOL, DEBT_TOKEN, '0xa9059cbb'),
    ],
    logs: [
      log(10, COL_TOKEN, 'Transfer(address,address,uint256)', [ROUTER, COL_VAULT, 1000n]),
      log(11, COL_VAULT, 'Transfer(address,address,uint256)', [ZERO, owner, 950n]),
      log(12, COL_VAULT, 'Deposit(address,address,uint256,uint256)', [ROUTER, owner, 1000n, 950n]),
      log(20, DEBT_TOKEN, 'Transfer(address,address,uint256)', [VAULT_OR_POOL, ACTOR, 700n]),
      log(21, VAULT_OR_POOL, 'Borrow(address,uint256)', [ACTOR, 700n]),
    ],
  });
  const good = mk();
  const out = runSubset(['0x6e553f65', '0x4b3fd148'], good.frames, good.logs);
  assert.equal(out.filter((r) => r.selector === '0x6e553f65').length, 1);
  const cred = out.filter((r) => r.selector === '0x4b3fd148');
  assert.equal(cred.length, 1);
  assert.equal(cred[0].poolAddress, VAULT_OR_POOL);
  assert.equal(cred[0].poolId, pad32(COL_VAULT));
  assert.equal(cred[0].tokenIn, COL_TOKEN);
  assert.equal(cred[0].tokenOut, DEBT_TOKEN);
  assert.equal(cred[0].receiptIndices, '21');

  const wrongOwner = mk(OTHER_ACTOR);
  assert.deepEqual(runSubset(['0x4b3fd148'], wrongOwner.frames, wrongOwner.logs), []);
  // composeFamilyObservations smoke check
  const composeFrames = good.frames.map((fr) => ({ ...fr, discoveryInput: fr.input, input: fr.input.slice(0, 10) }));
  const composed = composeFamilyObservations([], composeFrames, good.logs, { '0x6e553f65': rules['0x6e553f65'], '0x4b3fd148': rules['0x4b3fd148'] }, { '0x6e553f65': modules['0x6e553f65'], '0x4b3fd148': modules['0x4b3fd148'] });
  assert.equal(composed.length, 2);
});

test('Silo V1 (0x4b8a3529): collateralOnly=false succeeds; collateralOnly=true or mismatched user fails', () => {
  const mk = (collateralOnly = false, borrowSender = ROUTER) => ({
    frames: [
      f('', PAYER, ROUTER, '0x11112222'),
      f('0', ROUTER, VAULT_OR_POOL, abi.encodeFunctionData('deposit(address,uint256,bool)', [COL_TOKEN, 1000n, collateralOnly])),
      f('1', borrowSender, VAULT_OR_POOL, abi.encodeFunctionData('borrow(address,uint256)', [DEBT_TOKEN, 500n])),
    ],
    logs: [
      log(10, VAULT_OR_POOL, 'Deposit(address,address,uint256,bool)', [COL_TOKEN, ROUTER, 1000n, collateralOnly]),
      log(20, VAULT_OR_POOL, 'Borrow(address,address,uint256)', [DEBT_TOKEN, borrowSender, 500n]),
    ],
  });
  const good = mk(false, ROUTER);
  const out = runSubset(['0x4b8a3529'], good.frames, good.logs);
  assert.equal(out.length, 1);
  assert.equal(out[0].poolId, pad32(COL_TOKEN));
  assert.equal(out[0].tokenIn, COL_TOKEN);
  assert.equal(out[0].tokenOut, DEBT_TOKEN);
  assert.deepEqual(runSubset(['0x4b8a3529'], mk(true, ROUTER).frames, mk(true, ROUTER).logs), []);
  assert.deepEqual(runSubset(['0x4b8a3529'], mk(false, OTHER_ACTOR).frames, mk(false, OTHER_ACTOR).logs), []);
});
