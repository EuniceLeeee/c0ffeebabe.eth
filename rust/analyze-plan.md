# Rust migration plan: wt-r0-ra-audit (TypeScript/JavaScript)

1 package, 716 source files (306555 lines), 625 test files, 0 UI files, grouped into 6 units.

> Planned: what `--package` and `--include` chose. Left out: files `--include` does not match: 326 files (`analysis/src/ab-canary.ts`, `analysis/src/ab-production-evidence.ts`, `analysis/src/ab-promotion-close.ts`, `analysis/src/ab-resolution-sweep.ts`, `analysis/src/actions/`); files `--exclude` matches: 25 files (`listener/src/searcher/venues/selector-native/selector-032d2276-family/`, `listener/src/searcher/venues/selector-native/selector-10259f26-family/`, `listener/src/searcher/venues/selector-native/selector-1d8a7962-family/`, `listener/src/searcher/venues/selector-native/selector-2e1a7d4d-family/`, `listener/src/searcher/venues/selector-native/selector-2ec31fbc-family/`). `--package`, `--include` and `--exclude` choose what is planned.

| Ready | Caution | Blocked | Keep in source language |
| ---: | ---: | ---: | ---: |
| 3 | 2 | 1 | 0 |

## Start here

Check runtime dependencies and side effects before porting. Priority combines readiness, loops, tests and size. Test counts show direct runtime imports.

| # | Unit | Status | Next step | Lines | Priority | Readiness | Tests | Bridge | Main risks |
| ---: | --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |
| 1 | `listener/src/searcher/venues/token-transfer-semantics/` | ready | review | 48 | 58 | 81 | 0 | napi-rs | String offsets and slicing (7); Reflection and prototypes (1); Exceptions (5) |
| 2 | `listener/src/adapters/` | caution | review | 4902 | 24 | 0 | 108 | napi-rs | String offsets and slicing (41); Insertion-ordered maps and object keys (20); Async and promises (19) |

### `listener/src/searcher/venues/token-transfer-semantics/`

48 lines in 2 files, full import wave 0, priority 58, readiness 81, bridge **napi-rs**.

- 1 npm dependency not in the crate table: check it by hand.
- Leaf: imports no other unit.
- String offsets and slicing x7: `listener/src/searcher/venues/token-transfer-semantics/btb-bear.ts:11`, `listener/src/searcher/venues/token-transfer-semantics/btb-bear.ts:13`, `listener/src/searcher/venues/token-transfer-semantics/btb-bear.ts:23`
- Reflection and prototypes x1: `listener/src/searcher/venues/token-transfer-semantics/index.ts:19`
- Exceptions x5: `listener/src/searcher/venues/token-transfer-semantics/index.ts:17`, `listener/src/searcher/venues/token-transfer-semantics/index.ts:25`, `listener/src/searcher/venues/token-transfer-semantics/index.ts:27`
- Number semantics x2: `listener/src/searcher/venues/token-transfer-semantics/index.ts:25`, `listener/src/searcher/venues/token-transfer-semantics/index.ts:30`

### `listener/src/adapters/`

4902 lines in 7 files, full import wave 0, priority 24, readiness 0, bridge **napi-rs**.

- 1 npm dependency not in the crate table: check it by hand.
- compileResolvedPlanForBotVmV4: `root` is decoded inside (JSON.parse(flowNode.params.legs), listener/src/shared/executor/botvm-v4-dynamic-compiler.ts:1396): generated strings may miss cases that depend on the decoded content. Record real payloads with `--inputs`.
- One unit with `listener/src/shared/executor/`: they import each other, so they are ported together.
- Imports `listener/src/encoder.ts`, `listener/src/shared/`, `listener/src/shared/compiler/`, which this plan leaves out: plan them with `--include` if the port needs them.
- 108 test files import it directly.
- Status caution: read its risks before you pick it.
- String offsets and slicing x41: `listener/src/adapters/runtime-amount-program.ts:12`, `listener/src/adapters/runtime-amount-program.ts:53`, `listener/src/adapters/runtime-amount-program.ts:163`
- Insertion-ordered maps and object keys x20: `listener/src/adapters/runtime-amount-program.ts:16`, `listener/src/adapters/runtime-amount-program.ts:384`, `listener/src/adapters/runtime-amount-program.ts:449`
- Async and promises x19: `listener/src/shared/executor/botvm-execution-optimizer.ts:46`, `listener/src/shared/executor/botvm-execution-optimizer.ts:61`, `listener/src/shared/executor/botvm-execution-optimizer.ts:62`
- Callback-shaped APIs x6: `listener/src/adapters/runtime-amount-program.ts:306`, `listener/src/shared/executor/botvm-execution-optimizer.ts:50`, `listener/src/shared/executor/botvm-execution-optimizer.ts:101`
- Reflection and prototypes x5: `listener/src/shared/executor/botvm-executor.ts:42`, `listener/src/shared/executor/botvm-executor.ts:48`, `listener/src/shared/executor/botvm-executor.ts:54`
- State outside the arguments (globals, environment) x2: `listener/src/adapters/runtime-amount-program.ts:329`, `listener/src/shared/executor/amount-rounding.ts:21`
- Number semantics x109: `listener/src/adapters/runtime-amount-program.ts:299`, `listener/src/adapters/runtime-amount-program.ts:300`, `listener/src/adapters/runtime-amount-program.ts:318`
- Exceptions x75: `listener/src/adapters/runtime-amount-program.ts:30`, `listener/src/adapters/runtime-amount-program.ts:45`, `listener/src/adapters/runtime-amount-program.ts:49`
- JSON round-trips x11: `listener/src/adapters/runtime-amount-program.ts:405`, `listener/src/adapters/runtime-amount-program.ts:565`, `listener/src/shared/executor/botvm-executor.ts:328`
- Clock and random numbers x4: `listener/src/shared/executor/botvm-execution-optimizer.ts:58`, `listener/src/shared/executor/botvm-execution-optimizer.ts:63`, `listener/src/shared/executor/botvm-execution-optimizer.ts:151`

## Why these picks, and what is left to decide

- `listener/src/searcher/venues/token-transfer-semantics/`: Pick 1 of 2: priority 58, readiness 81, 48 lines, status ready. Runtime wave 0. Review the flagged boundaries before recording.
  - No Rust crate is known for `ethers`: find one, or port it first.
  - Look at `listener/src/searcher/venues/token-transfer-semantics/btb-bear.ts:11`, `listener/src/searcher/venues/token-transfer-semantics/btb-bear.ts:13`, `listener/src/searcher/venues/token-transfer-semantics/btb-bear.ts:23`.
- `listener/src/adapters/`: Pick 2 of 2: priority 24, readiness 0, 4902 lines, status caution. Runtime wave 0. The import cycle includes `listener/src/shared/executor/`. Review the flagged boundaries before recording.
  - Include the omitted runtime imports or document how they will stay in the host.
  - Trace one entry through the cycle and test that boundary before splitting it.
  - Check for shared state on this path. Compare repeated calls and a fresh run.
  - Check for time or randomness on this path. Pin those inputs before recording.
  - No Rust crate is known for `ethers`: find one, or port it first.
  - 14 of 54 exports cannot cross the bridge as declared: `bridge` keeps them in the original and says why.
  - Look at `listener/src/adapters/runtime-amount-program.ts:329`, `listener/src/shared/executor/botvm-execution-optimizer.ts:58`, `listener/src/adapters/runtime-amount-program.ts:12`, `listener/src/adapters/runtime-amount-program.ts:53`, `listener/src/adapters/runtime-amount-program.ts:163`.
- `listener/src/searcher/venues/local-state-models/`: Defer this unit until the checks below are resolved. Runtime wave 2. Check `listener/src/searcher/` first.
  - Runtime dependency `listener/src/searcher/`. `blindResolvedRuntimeEnvironment` is defined twice. Rename one export. If they are in separate files, you can bridge a file alone.
  - Runtime dependency `listener/src/searcher/`. Resolve the blocker or isolate this dependency behind a data-only interface.
  - Runtime dependency `listener/src/searcher/`. Resolve the missing imports and check the dependency order again.
  - Runtime dependency `listener/src/searcher/`. Include the omitted runtime imports or document how they will stay in the host.
  - Runtime dependency `listener/src/searcher/`. Verify the external package boundary before choosing a Rust replacement.
  - Runtime dependency `listener/src/searcher/`. Trace one entry through the cycle and test that boundary before splitting it.
  - Runtime dependency `listener/src/searcher/`. Check for shared state on this path. Compare repeated calls and a fresh run.
  - Runtime dependency `listener/src/searcher/`. Check for time or randomness on this path. Pin those inputs before recording.
  - Runtime dependency `listener/src/searcher/`. Compare arguments after each call as well as the return value.
  - Runtime dependency `listener/src/searcher/`. Capture and compare stdout. Check constructor output separately from class replay.
  - 1 of 7 exports cannot cross the bridge as declared: `bridge` keeps it in the original and says why.
  - Look at `listener/src/searcher/blind-production-runtime.ts:66`, `listener/src/searcher/blind-production-sanitize.ts:11`, `listener/src/searcher/venues/declarative-definition.ts`, `listener/src/searcher/adapter-family-discovery-checkpoint.ts:550`, `listener/src/searcher/adapter-runtime-coordinator.ts:321`.

## Order by package

The full import wave includes type-only dependencies. Use the runtime plan under Start here for port order.

### 1. mev-listener (`listener`, node, 625 test files)

| Full import wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `listener/src/searcher/venues/token-transfer-semantics/` | ready | 48 | 81 | napi-rs | String offsets and slicing (7); Reflection and prototypes (1) |
| 0 | `listener/src/adapters/` | caution | 4902 | 0 | napi-rs | String offsets and slicing (41); Insertion-ordered maps and object keys (20) |
| 1 | `listener/src/searcher/` | blocked | 300933 | 0 | napi-rs | String offsets and slicing (1379); Regex features the `regex` crate lacks (329) |
| 2 | `listener/src/searcher/venues/local-state-models/` | ready | 47 | 97 | napi-rs | Reflection and prototypes (1); Callback-shaped APIs (1) |
| 2 | `listener/src/searcher/templates/family-plugin/` | ready | 26 | 96 | napi-rs | Reflection and prototypes (9) |
| 2 | `listener/src/searcher/live-backends/` | caution | 599 | 47 | napi-rs | String offsets and slicing (4); Async and promises (48) |

## npm dependencies

| Package | Units | Rust | Fit | Note |
| --- | ---: | --- | --- | --- |
| `ethers` | 4 | ? | unknown |  |
| `typescript` | 1 | oxc | partial | Parsing is covered. Type checking has no Rust equivalent. |
| `ws` | 1 | tokio-tungstenite | good |  |

Fit is a judgement; no row here was tested. An input in a note shows one known difference, not every one.

## Blocked

- `listener/src/searcher/`: Uses dynamic code (eval, code built at runtime or computed imports).

## Risk guide

- **String offsets and slicing** (High): Rust slices strings at UTF-8 byte offsets that fall on character boundaries. Convert offsets from the source's indexing units as needed and test with non-ASCII text.
- **Regex features the `regex` crate lacks** (High): Lookaround, backreferences and the `y` flag are not in the `regex` crate. Use `fancy-regex` for those patterns, or rewrite them, and test them on non-ASCII text: `\w`, `\b` and case-insensitive matching differ between engines even where a pattern compiles. JS `/i` without `u` never matches a non-ASCII letter to an ASCII one, Rust `(?i)` does (`ſ` matches `s`, the Kelvin sign `K` matches `k`): write `(?i-u)` or compare with `eq_ignore_ascii_case`.
- **Regexes built at runtime** (High): Patterns come from data or config, in the original language's regex syntax. Rust regex syntax differs, so user-visible behavior can change. Pin it with tests on real patterns.
- **Dynamic code (eval, code built at runtime, computed import)** (High): eval, code built and run at runtime, and computed imports have no Rust equivalent. Keep this part in the original language or replace it with an explicit registry.
- **Dynamic typing** (Medium): Values whose shape is checked at runtime need an explicit Rust enum or `serde_json::Value`.
- **Insertion-ordered maps and object keys** (Medium): JS Map, Set and object keys keep insertion order. `HashMap` does not: use `indexmap` wherever order reaches output. With serde_json's `preserve_order`, `Map::remove` swaps the last key into the hole: use `shift_remove` for JS `delete`. Sort with `js::sort` when a comparator can return NaN: the order then depends on V8's algorithm.
- **Exceptions** (Low): Represent source exceptions with `Result`. Preserve the original exception type and message when errors cross the bridge.
- **Async and promises** (Medium): Promises become futures. Bridge with napi-rs `async fn` or `wasm-bindgen-futures`, or keep the async shell in JS and port the sync core.
- **Generators** (Medium): Lazy generators become iterators, or return a collected Vec across the bridge.
- **Class inheritance** (Medium): Class hierarchies become traits plus composition; `instanceof` checks become enums.
- **Reflection and prototypes** (Medium): Proxy, Reflect, Symbol and prototype tricks need a redesign, not a translation.
- **Callback-shaped APIs** (Medium): Function-typed parameters and methods cross the bridge on every call. Keep boundaries coarse: pass data in, get data out.
- **Number semantics** (Low): JS numbers are f64; bitwise ops truncate to i32; parseInt is lenient. Pick Rust integer types deliberately. Printing differs: `${n}` gives `1e+21`, `1e-7` and `0` for -0 where Rust's `{}` does not, so use `js::number_to_string`. `Math.round` rounds halves up (-2.5 gives -2), Rust's `round` away from zero: use `js::math_round`. `toFixed` rounds exact halves up ((2.5).toFixed(0) is "3"), Rust's `{:.0}` to even.
- **JSON round-trips** (Low): JSON.stringify key order and number formatting must match `serde_json` output if the result is user-visible.
- **Clock and random numbers** (Low): Results that depend on the time or on random numbers differ on every run, so a plain recording cannot pin them down. Record with `record --pin-clock` (TS/JS with the napi bridge, Python): `Date.now()`, `new Date()` and `Math.random` (`time.time`, `datetime.now` and `random`) then return fixed values during record, diff and gate, and the port reads the same ones from `src/port/pinned.rs` (`now_ms()`, `random()`, a documented mulberry32). Or pass the time and the seed in as parameters.
- **Intl and locale-aware strings** (High): `Intl.Segmenter`, `Intl.Collator`, `normalize` and the `toLocale*` methods run on the engine's ICU data. ICU4X (`icu_segmenter`, `icu_collator`, `icu_normalizer`) covers them, but engines still differ at the edges: V8 splits a katakana compound such as "ドラゴンクエスト" with its CJK dictionary where ICU4X keeps it whole. Record CJK, Thai and accented inputs, and list a difference you accept in `known-diffs.jsonl`.
- **Date parsing** (High): `Date.parse` and `new Date(string)` accept implementation-defined formats: V8 takes `Wed, 25 Nov 2026 10:00:00 GMT`, `May 1, 21` and `Wed Sep 1 2021 08:43:51 (Coordinated Universal Time)`, rolls `2026-02-30` over to 2 March, and reads a date-time without a zone in local time. No crate parses the same set. Port the formats the data really holds, and test them with a generator of date strings, not only the recorded cases: dates inside other encodings rarely come out of `record` or `fuzz`.
- **URL and encoding APIs** (Medium): `new URL` and `URLSearchParams` follow the WHATWG URL standard: the `url` crate does too (`host` with a default port dropped, IDNA to Punycode, `query_pairs` for `searchParams`). `atob` validates its input before decoding, `TextDecoder` replaces bad UTF-8 and drops a leading BOM, `btoa` takes Latin-1: port each exactly, and record malformed inputs.
- **State outside the arguments (globals, environment)** (Medium): A function that reads or changes a module, package or global variable, or reads the environment, does not depend on its arguments alone: a port owns a second copy of the variable (other code of the source module no longer sees its changes) and a recording holds this machine's value. `bridge` keeps such an export in the source language; port it together with the state, or pass the state in as a parameter.

`js::` is the crate's `src/js.rs`. `bridge` leaves it out when no function needs it for its arguments or result. To get it, create it empty and run `rust-anything refresh <crate>`.

## Whole app

Shape: **server**.

| Entry point | Kind | Found from |
| --- | --- | --- |
| `listener/src/searcher/backrun/historical-victim-rpc.ts` | server | `createServer(` at listener/src/searcher/backrun/historical-victim-rpc.ts:35 |
| `listener/src/searcher/live-dryrun-replay-cli.ts` | server | `.listen(` at listener/src/searcher/live-dryrun-replay-cli.ts:1024 |
| `listener/src/searcher/simulator/acceptance-batch-rpc.ts` | server | `.listen(` at listener/src/searcher/simulator/acceptance-batch-rpc.ts:1316 |

### Every dependency

| Dependency | Declared | Used by | Rust | Fit | Note |
| --- | --- | --- | --- | --- | --- |
| `ethers` | yes | 4 | ? | unknown |  |
| `typescript` | no | 1 | oxc | partial | Parsing is covered. Type checking has no Rust equivalent. |
| `ws` | yes | 1 | tokio-tungstenite | good |  |

Fit is a judgement; no row here was tested. An input in a note shows one known difference, not every one.

### Pieces, in port order

- wave 0: `listener/src/adapters/`, `listener/src/shared/executor/`, tangled: one piece (4902 lines)
- wave 0: `listener/src/searcher/venues/token-transfer-semantics/` (48 lines)
- wave 1: `listener/src/searcher/`, `listener/src/searcher/backrun/`, `listener/src/searcher/claim/`, `listener/src/searcher/detector/`, `listener/src/searcher/execution/`, `listener/src/searcher/generated/`, `listener/src/searcher/orderflow/`, `listener/src/searcher/planner/`, `listener/src/searcher/runtime/`, `listener/src/searcher/simulator/`, `listener/src/searcher/solver/`, `listener/src/searcher/templates/`, `listener/src/searcher/venues/`, `listener/src/searcher/venues/production-families/`, `listener/src/searcher/venues/selector-native/`, `listener/src/searcher/venues/selector-native/selector-022c0d9f-family/`, `listener/src/searcher/venues/selector-native/selector-48c89491-family/`, `listener/src/searcher/witness-replay/`, tangled: one piece (300933 lines)
- wave 2: `listener/src/searcher/live-backends/` (599 lines)
- wave 2: `listener/src/searcher/templates/family-plugin/` (26 lines)
- wave 2: `listener/src/searcher/venues/local-state-models/` (47 lines)

### Decisions for the user

**D1** (shape): The app is a server, entered through listener/src/searcher/backrun/historical-victim-rpc.ts, listener/src/searcher/live-dryrun-replay-cli.ts, listener/src/searcher/simulator/acceptance-batch-rpc.ts. Port every entry point, in that shape?

> Yes: an axum front door (`app front-door`) takes the server over first

**D2** (error text): `app replay` compares the original's error messages (error bodies) byte for byte. Is their exact wording part of the contract (scripts or users match on it)?

> Keep it exact (the default) when anything reads the messages; otherwise record with `--error-bodies status-only`, so a case that fails with the original's exit code or status passes on other wording

**D3** (blocked listener/src/searcher/): listener/src/searcher/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D4** (dependency ethers): Which crate replaces ethers (used by 4 units)?

> Research it against primary sources into rust/research/ethers.md before porting what uses it

**D5** (dependency typescript): typescript maps to oxc only in part (used by 1 unit; Parsing is covered. Type checking has no Rust equivalent). Use it?

> Use oxc, and record cases for the behavior it does not cover

**D6** (tangled units): listener/src/adapters/, listener/src/shared/executor/ import each other (4902 lines). Port them as one piece?

> Yes: one piece in wave 0, no glue between its parts

**D7** (tangled units): listener/src/searcher/, listener/src/searcher/backrun/, listener/src/searcher/claim/, listener/src/searcher/detector/, listener/src/searcher/execution/, listener/src/searcher/generated/, listener/src/searcher/orderflow/, listener/src/searcher/planner/, listener/src/searcher/runtime/, listener/src/searcher/simulator/, listener/src/searcher/solver/, listener/src/searcher/templates/, listener/src/searcher/venues/, listener/src/searcher/venues/production-families/, listener/src/searcher/venues/selector-native/, listener/src/searcher/venues/selector-native/selector-022c0d9f-family/, listener/src/searcher/venues/selector-native/selector-48c89491-family/, listener/src/searcher/witness-replay/ import each other (300933 lines). Port them as one piece?

> Yes: one piece in wave 1, no glue between its parts

