// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "./interfaces/IERC20.sol";
import {Constants} from "./Constants.sol";
import {RuntimeAmountVM} from "./RuntimeAmountVM.sol";

/// @title BotVM — Readable replica of MEV bot's action interpreter
/// @notice Implements 9 of the original bot's 15 opcodes, enough to replay the wstUSR arb.
///         See docs/bot-vm-analysis.md for the full reverse engineering.
///
/// Architecture (mirrors original bot):
///   - execute(script)     : owner entry, runs VM loop
///   - execSubscript(script): self-call entry (opcode 0x00 calling self)
///   - fallback()          : protocol callback entry, reads field2 from TSLOT 0x1337
///   - _runVM(script)      : shared VM loop, 9 opcodes
///
/// TSLOT 0x1337 state register — packed 7 bytes:
///   field1 (1B): callback_active flag
///   field2 (3B): resume_offset — calldata offset where sub-script bytes start
///   field3 (3B): auxiliary_offset
/// The low 160 bits hold the authenticated runtime callback target. Legacy
/// state updates preserve those bits; zero means legacy callback semantics.
contract BotVM is RuntimeAmountVM {
    address public immutable owner;

    /// @dev Self-call selector: keccak256("execSubscript(bytes)")[:4]
    bytes4 private constant SUBSCRIPT_SELECTOR = bytes4(keccak256("execSubscript(bytes)"));

    /// @dev Transient storage slot for VM state, same as original bot.
    uint256 private constant STATE_SLOT = 0x1337;

    // Sqrt price limits for Uniswap V3
    uint160 private constant MIN_SQRT_PRICE = 4295128740;
    uint160 private constant MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970341;

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    constructor() {
        owner = msg.sender;
    }

    // ─── Entry Points ─────────────────────────────────────────────

    /// @notice Owner entry: execute a packed opcode script.
    function execute(bytes calldata script) external onlyOwner {
        _runVM(script);
    }

    /// Script follows the selector directly, without ABI offset/length/padding.
    /// Runtime callback payloads and their amount/hash offsets are unchanged.
    function executeRaw() external onlyOwner {
        _runVM(msg.data[4:]);
    }

    /// @notice Self-call entry: run a sub-script. Only callable by self.
    ///         Original bot uses selector 0xcabcfc90 for this path.
    function execSubscript(bytes calldata script) external {
        require(msg.sender == address(this), "not self");
        _runVM(script);
    }

    /// @notice Protocol callback entry. Reads field2 from TSLOT 0x1337 to locate
    ///         the sub-script inside the callback's calldata, then runs it.
    ///
    /// How it works (Mode B from bot-vm-analysis.md):
    ///   1. Before calling a protocol (e.g. Morpho.flashLoan), the script sets
    ///      field2 = calldata offset where the nested bytes payload starts.
    ///   2. The protocol calls back (onMorphoFlashLoan, unlockCallback, etc.).
    ///   3. This fallback reads field2, extracts the sub-script from msg.data
    ///      at that offset, and runs the VM on it.
    ///
    /// Offset values (from ABI encoding, pre-computed off-chain):
    ///   - onMorphoFlashLoan(uint256, bytes):            field2 = 100
    ///   - unlockCallback(bytes):                        field2 = 68
    ///   - uniswapV3SwapCallback(int256, int256, bytes): field2 = 132
    fallback() external payable {
        uint256 state;
        assembly ("memory-safe") { state := tload(STATE_SLOT) }
        uint24 field2 = uint24(state >> 224);

        if (field2 == 0) return; // no pending callback — empty return

        // field2 points to start of bytes content in msg.data.
        // The ABI-encoded bytes length sits 32 bytes before that.
        uint256 scriptLen;
        uint256 scriptStart = uint256(field2);
        assembly ("memory-safe") {
            scriptLen := calldataload(sub(scriptStart, 32))
        }
        // Authenticate and execute the same allocation, rather than copying
        // the callback once to hash it and a second time to interpret it.
        bytes memory script = _checkRuntimeCallback(scriptStart, scriptLen, state);
        _runVM(script);
    }

    receive() external payable {}

    // ─── VM Loop ──────────────────────────────────────────────────

    /// @dev Execute packed opcode stream. Each opcode is 1 byte followed by
    ///      variable-length parameters. See docs/bot-vm-analysis.md §4.
    function _runVM(bytes memory script) internal {
        uint256 ip = 0; // instruction pointer (avoid 'pc' — reserved in Yul)
        uint256 end = script.length;

        // The compiler's runtime entry is normally a single 0x0e program.
        // Keep the multi-opcode interpreter for all other scripts. Exact
        // length matching prevents trailing actions from being skipped.
        // Call-only 0x0f has neither an unused amount nor a duplicate length.
        uint256 start;
        uint256 size;
        uint256 amount;
        bool validVersion = true;
        assembly ("memory-safe") {
            let header := mload(add(script, 32))
            let first := byte(0, header)
            if and(gt(end, 2), eq(first, 15)) {
                start := 1
                size := sub(end, 1)
                validVersion := eq(byte(1, header), 2)
            }
            if and(gt(end, 35), eq(first, 14)) {
                size := shr(232, mload(add(script, 65)))
                amount := mload(add(script, 33))
                if eq(size, sub(end, 36)) { start := 36 }
            }
        }
        require(validVersion, "runtime sequence version");
        if (start != 0) {
            _runRuntimeProgramSlice(script, start, size, amount);
            return;
        }

        while (ip < end) {
            uint8 op = uint8(script[ip]);
            ip += 1;

            if (op == 0x00) {
                // ── CALL (no value) ──
                // Layout: [addr:20][payload_len:3][payload:N]
                address target = _readAddress(script, ip);
                uint24 payloadLen = _readUint24(script, ip + 20);
                bytes memory payload = _readBytes(script, ip + 23, payloadLen);

                (bool ok, bytes memory result) = target.call(payload);
                if (!ok) _bubbleRuntimeHopFailure(result, "call failed");

                ip += 23 + payloadLen;
            }
            else if (op == 0x01) {
                // ── CALL (with value) ──
                // Layout: [addr:20][value:12][payload_len:3][payload:N]
                address target = _readAddress(script, ip);
                uint96 value = _readUint96(script, ip + 20);
                uint24 payloadLen = _readUint24(script, ip + 32);
                bytes memory payload = _readBytes(script, ip + 35, payloadLen);

                (bool ok, bytes memory result) = target.call{value: value}(payload);
                if (!ok) _bubbleRuntimeHopFailure(result, "call+value failed");

                ip += 35 + payloadLen;
            }
            else if (op == 0x02) {
                // ── SET_FIELD2 ──
                // Layout: [new_field2:3]
                uint24 newField2 = _readUint24(script, ip);
                (uint8 f1,,) = _loadState();
                _saveState(f1, newField2, 0); // field3 cleared
                ip += 3;
            }
            else if (op == 0x03) {
                // ── RETURN ──
                // Layout: [data_len:3][data:N]
                uint24 dataLen = _readUint24(script, ip);
                require(ip + 3 + dataLen <= end, "script return bounds");
                uint256 ipLocal = ip; // shadow for assembly
                // Copy return data and halt
                assembly ("memory-safe") {
                    let dataStart := add(add(script, 32), add(ipLocal, 3))
                    return(dataStart, dataLen)
                }
                // unreachable
            }
            else if (op == 0x04) {
                // ── WETH_UNWRAP ──
                // No params. Unwrap all WETH balance.
                uint256 bal = IERC20(Constants.WETH).balanceOf(address(this));
                if (bal > 0) {
                    (bool ok,) = Constants.WETH.call(
                        abi.encodeWithSignature("withdraw(uint256)", bal)
                    );
                    require(ok, "weth unwrap failed");
                }
            }
            else if (op == 0x05) {
                // ── CLEAR_STATE ──
                // Clear field2 and field3, preserve field1.
                (uint8 f1,,) = _loadState();
                _saveState(f1, 0, 0);
            }
            else if (op == 0x06) {
                // ── SET_FIELD3 ──
                // Layout: [new_field3:3]
                uint24 newField3 = _readUint24(script, ip);
                (uint8 f1,,) = _loadState();
                _saveState(f1, 0, newField3); // field2 cleared
                ip += 3;
            }
            else if (op == 0x07) {
                // ── CLEAR_FIELD1 ──
                // Clear callback_active flag. Preserve field2/field3.
                (,uint24 f2, uint24 f3) = _loadState();
                _saveState(0, f2, f3);
            }
            else if (op == 0x08) {
                // ── ASSERT_BALANCE_GTE ──
                // Layout: [token:20][threshold:32]
                // Revert if balance of token held by this contract < threshold.
                address token = _readAddress(script, ip);
                uint256 threshold = _readUint256(script, ip + 20);
                require(
                    IERC20(token).balanceOf(address(this)) >= threshold,
                    "min profit"
                );
                ip += 52;
            }
            else if (op == 0x09) {
                // ACTUAL_AMOUNT_FLOW v1. All amounts/scripts were separately
                // quoted and encoded by their original Family. Runtime chooses
                // only the case matching the preceding leg's measured delta.
                require(ip + 3 <= end, "flow header");
                uint256 size = _readUint24(script, ip);
                require(ip + 3 + size <= end, "flow bounds");
                _runAmountFlow(_readBytes(script, ip + 3, size));
                ip += 3 + size;
            }
            else if (op == 0x0a) {
                // ENSURE_ALLOWANCE: token, spender, minimum required, grant.
                // Checked where the spend occurs, including repeated uses and
                // actual-amount branches. No off-chain allowance assumption.
                require(ip + 104 <= end, "allowance bounds");
                _ensureAllowance(_readAddress(script, ip), _readAddress(script, ip + 20),
                    _readUint256(script, ip + 40), _readUint256(script, ip + 72));
                ip += 104;
            }
            else if (op == 0x0b) {
                // WRAP_NATIVE_DELTA: run a bounded sub-script and wrap only
                // the ETH it adds. Snapshots are invocation-local, so nested
                // callbacks cannot overwrite another invocation's baseline.
                require(ip + 3 <= end, "native wrap header");
                uint256 size = _readUint24(script, ip);
                require(ip + 3 + size <= end, "native wrap bounds");
                uint256 nativeBefore = address(this).balance;
                // Contain RETURN/STOP in the child invocation: it must never
                // bypass wrapping and the post-execution inventory checks.
                (bool executed, bytes memory result) = address(this).call(abi.encodeWithSelector(
                    SUBSCRIPT_SELECTOR, _readBytes(script, ip + 3, size)));
                if (!executed) _bubbleRuntimeHopFailure(result, "native wrap action failed");
                require(address(this).balance >= nativeBefore, "native inventory consumed");
                uint256 received = address(this).balance - nativeBefore;
                if (received != 0) {
                    uint256 wethBefore = IERC20(Constants.WETH).balanceOf(address(this));
                    (bool ok,) = Constants.WETH.call{value: received}(abi.encodeWithSignature("deposit()"));
                    require(ok, "native wrap failed");
                    require(IERC20(Constants.WETH).balanceOf(address(this)) == wethBefore + received,
                        "native wrap amount");
                }
                require(address(this).balance == nativeBefore, "native wrap residual");
                ip += 3 + size;
            }
            else if (op == 0x0c) {
                require(ip + 3 <= end, "runtime flow header");
                uint256 size = _readUint24(script, ip);
                require(ip + 3 + size <= end, "runtime flow bounds");
                _runRuntimeAmountFlow(_readBytes(script, ip + 3, size));
                ip += 3 + size;
            }
            else if (op == 0x0e) {
                require(ip + 35 <= end, "runtime program header");
                uint256 size = _readUint24(script, ip + 32);
                require(ip + 35 + size <= end, "runtime program bounds");
                _runRuntimeProgramSlice(script, ip + 35, size, _readUint256(script, ip));
                ip += 35 + size;
            }
            else if (op == 0x0d) {
                // ── REVERT ──
                // Layout: [data_len:3][data:N]
                uint24 dataLen = _readUint24(script, ip);
                require(ip + 3 + dataLen <= end, "script revert bounds");
                uint256 ipLocal = ip;
                assembly ("memory-safe") {
                    let dataStart := add(add(script, 32), add(ipLocal, 3))
                    revert(dataStart, dataLen)
                }
                // unreachable
            }
            else if (op == 0x10) {
                // ── NATIVE_COINBASE_SWEEP (BotVM v2) ──
                // Layout: [bribeWei:12][minProfitWei:12][innerScript:remaining]
                require(ip + 24 <= end, "sweep header");
                uint256 bribeWei = _readUint96(script, ip);
                uint256 minProfitWei = _readUint96(script, ip + 12);
                require(minProfitWei > 0 && bribeWei <= minProfitWei, "sweep config");
                uint256 preWeth = IERC20(Constants.WETH).balanceOf(address(this));
                _runVM(_readBytes(script, ip + 24, end - (ip + 24)));
                uint256 postWeth = IERC20(Constants.WETH).balanceOf(address(this));
                require(postWeth >= preWeth && postWeth - preWeth >= minProfitWei, "min profit");
                assembly ("memory-safe") { tstore(STATE_SLOT, 1) }
                (bool unwrapped,) = Constants.WETH.call(
                    abi.encodeWithSignature("withdraw(uint256)", minProfitWei)
                );
                require(unwrapped, "weth unwrap failed");
                if (bribeWei > 0) {
                    (bool tipped,) = block.coinbase.call{value: bribeWei}("");
                    require(tipped, "coinbase tip failed");
                }
                uint256 ownerPayout = minProfitWei - bribeWei;
                if (ownerPayout > 0) {
                    (bool swept,) = owner.call{value: ownerPayout}("");
                    require(swept, "owner sweep failed");
                }
                ip = end;
            }
            else {
                revert("invalid opcode");
            }
        }
    }

    function _ensureAllowance(address token, address spender, uint256 minimum, uint256 grant) internal {
        require(token != address(0) && spender != address(0) && minimum > 0 && grant >= minimum, "allowance config");
        require(token.code.length > 0, "allowance token has no code");
        if (_readAllowance(token, spender) >= minimum) return;
        // Tokens requiring zero-before-nonzero use the fallback only when the
        // direct approval fails. Neither path revokes after the swap or widens
        // the requested grant. Explicit raw approve(0) remains a separate op.
        if (!_tryApprove(token, spender, grant)) {
            require(_tryApprove(token, spender, 0), "allowance reset failed");
            require(_readAllowance(token, spender) == 0, "allowance not reset");
            require(_tryApprove(token, spender, grant), "allowance approve failed");
        }
        require(_readAllowance(token, spender) == grant, "allowance not set");
    }

    function _readAllowance(address token, address spender) internal view returns (uint256 value) {
        (bool ok, bytes memory result) = token.staticcall(abi.encodeCall(IERC20.allowance, (address(this), spender)));
        require(ok && result.length == 32, "allowance read failed");
        value = abi.decode(result, (uint256));
    }

    function _tryApprove(address token, address spender, uint256 amount) internal returns (bool) {
        (bool ok, bytes memory result) = token.call(abi.encodeCall(IERC20.approve, (spender, amount)));
        if (!ok) return false;
        if (result.length == 0) return true;
        if (result.length != 32) return false;
        uint256 returned;
        assembly ("memory-safe") { returned := mload(add(result, 32)) }
        return returned == 1;
    }

    // ─── TSLOT 0x1337 State Management ────────────────────────────

    /// @dev No persistent/transient amount register: protocol callbacks cannot
    /// overwrite the parent flow's measured amount. Only ERC20 balance DELTAS,
    /// never the executor's total inventory, select the next exact input.
    function _runAmountFlow(bytes memory data) internal {
        require(data.length >= 34, "flow short");
        uint256 amount = _readUint256(data, 0);
        uint256 tolerance = uint8(data[32]);
        uint256 steps = uint8(data[33]);
        require(amount > 0 && tolerance <= 1 && steps > 0 && steps <= 6, "flow config");
        uint256 ip = 34;
        address previousToken;
        for (uint256 step; step < steps; ++step) {
            require(ip + 44 <= data.length, "flow step");
            address tokenIn = _readAddress(data, ip);
            address tokenOut = _readAddress(data, ip + 20);
            uint256 cases = uint8(data[ip + 40]);
            uint256 end = ip + 44 + _readUint24(data, ip + 41);
            require(end <= data.length && cases > 0 && tokenIn != tokenOut, "flow step bounds");
            require(step == 0 || tokenIn == previousToken, "flow continuity");
            (bytes memory action, uint256 quoted) = _selectAmountAction(data, ip + 44, end, cases, amount);
            ip = end;
            require(quoted > tolerance, "flow quote");
            uint256 beforeIn = IERC20(tokenIn).balanceOf(address(this));
            uint256 beforeOut = IERC20(tokenOut).balanceOf(address(this));
            require(beforeIn >= amount, "flow input balance");
            _runVM(action);
            require(IERC20(tokenIn).balanceOf(address(this)) == beforeIn - amount, "flow input delta");
            uint256 afterOut = IERC20(tokenOut).balanceOf(address(this));
            require(afterOut >= beforeOut, "flow output balance");
            amount = afterOut - beforeOut;
            require(amount >= quoted - tolerance, "flow output shortfall");
            // Subtraction avoids overflowing quoted + tolerance at uint256.max.
            require(amount <= quoted || amount - quoted <= tolerance, "flow output surplus");
            // The next step still requires a separately quoted exact input;
            // accepting +/-1 never leaves dust or spends prior inventory.
            previousToken = tokenOut;
        }
        require(ip == data.length, "flow trailing data");
    }

    function _selectAmountAction(bytes memory data, uint256 ip, uint256 end, uint256 cases, uint256 amount)
        internal pure returns (bytes memory action, uint256 quoted)
    {
            require(ip + 3 <= end, "flow template");
            uint256 baseSize = _readUint24(data, ip);
            uint256 baseStart = ip + 3;
            ip = baseStart + baseSize;
            require(ip <= end, "flow template bounds");
            uint256 selected;
            uint256 selectedSize;
            uint256 selectedMode;
            bool found;
            for (uint256 c; c < cases; ++c) {
                require(ip + 68 <= end, "flow case");
                uint256 mode = uint8(data[ip + 64]);
                uint256 size = _readUint24(data, ip + 65);
                require(mode <= 1 && (mode == 1 || size > 0) && ip + 68 + size <= end, "flow case bounds");
                if (_readUint256(data, ip) == amount) {
                    require(!found, "flow duplicate input");
                    found = true;
                    quoted = _readUint256(data, ip + 32);
                    selected = ip + 68;
                    selectedSize = size;
                    selectedMode = mode;
                }
                ip += 68 + size;
            }
            require(ip == end && found, "flow unquoted input");
            action = selectedMode == 0 ? _readBytes(data, selected, selectedSize)
                : _readBytes(data, baseStart, baseSize);
            if (selectedMode == 1) {
                uint256 patchEnd = selected + selectedSize;
                while (selected < patchEnd) {
                    require(selected + 4 <= patchEnd, "flow patch");
                    uint256 offset = _readUint24(data, selected);
                    uint256 size = uint8(data[selected + 3]);
                    selected += 4;
                    require(size > 0 && selected + size <= patchEnd && offset + size <= action.length, "flow patch bounds");
                    for (uint256 j; j < size; ++j) action[offset + j] = data[selected + j];
                    selected += size;
                }
            }
            require(action.length > 0, "flow empty action");
    }

    /// @dev Unpack field1 (1B), field2 (3B), field3 (3B) from TSLOT 0x1337.
    ///      Exact replica of the original bot's bit layout.
    function _loadState() internal view returns (uint8 field1, uint24 field2, uint24 field3) {
        uint256 word;
        assembly ("memory-safe") {
            word := tload(STATE_SLOT)
        }
        field1 = uint8(word >> 248);
        field2 = uint24((word << 8) >> 232);
        field3 = uint24((word << 32) >> 232);
    }

    /// @dev Pack and store fields into TSLOT 0x1337.
    function _saveState(uint8 f1, uint24 f2, uint24 f3) internal {
        uint256 packed = (uint256(f1) << 248) | (uint256(f2) << 224) | (uint256(f3) << 200);
        assembly ("memory-safe") {
            // Legacy opcodes may change their own fields, never disable the
            // surrounding runtime call's authenticated callback scope.
            tstore(STATE_SLOT, or(packed, and(tload(STATE_SLOT), 0xffffffffffffffffffffffffffffffffffffffff)))
        }
    }

    // ─── Calldata Parsing Helpers ─────────────────────────────────

    /// @dev Read 20-byte address from script at offset.
    function _readAddress(bytes memory script, uint256 offset) internal pure returns (address addr) {
        require(offset <= script.length && script.length - offset >= 20, "script address bounds");
        assembly ("memory-safe") {
            addr := shr(96, mload(add(add(script, 32), offset)))
        }
    }

    /// @dev Read 3-byte uint24 from script at offset.
    function _readUint24(bytes memory script, uint256 offset) internal pure returns (uint24 val) {
        require(offset <= script.length && script.length - offset >= 3, "script size bounds");
        assembly ("memory-safe") {
            val := shr(232, mload(add(add(script, 32), offset)))
        }
    }

    /// @dev Read 12-byte uint96 from script at offset.
    function _readUint96(bytes memory script, uint256 offset) internal pure returns (uint96 val) {
        require(offset <= script.length && script.length - offset >= 12, "script value bounds");
        assembly ("memory-safe") {
            val := shr(160, mload(add(add(script, 32), offset)))
        }
    }

    /// @dev Read 32-byte uint256 from script at offset.
    function _readUint256(bytes memory script, uint256 offset) internal pure returns (uint256 val) {
        require(offset <= script.length && script.length - offset >= 32, "script word bounds");
        assembly ("memory-safe") {
            val := mload(add(add(script, 32), offset))
        }
    }

    /// @dev Read N bytes from script at offset.
    function _readBytes(bytes memory script, uint256 offset, uint256 length)
        internal
        pure
        returns (bytes memory result)
    {
        require(offset <= script.length && length <= script.length - offset, "script slice bounds");
        result = new bytes(length);
        assembly ("memory-safe") {
            mcopy(add(result, 32), add(add(script, 32), offset), length)
        }
    }

    // ─── Owner Utilities ──────────────────────────────────────────

    function sweep(address token) external onlyOwner {
        uint256 bal = IERC20(token).balanceOf(address(this));
        if (bal > 0) {
            (bool ok,) = token.call(
                abi.encodeWithSelector(IERC20.transfer.selector, owner, bal)
            );
            require(ok, "sweep failed");
        }
    }
}
