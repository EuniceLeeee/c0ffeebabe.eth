import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUST_ENUMERATOR_API_VERSION, RUST_ENUMERATOR_ROOT, RUST_ENUMERATOR_BINARY, RUST_ENUMERATOR_RECEIPT,
  enumerationSha256, rustEnumerationSourceHash } from "./src/searcher/detector/blockscan-rust-artifact.ts";

const sourceSha256 = rustEnumerationSourceHash();
const compiler = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
const host = compiler.match(/^host: (.+)$/m)?.[1];
if (!host) throw new Error("Cannot determine the native enumeration build target");
// The source and lockfile, not a previous locally installed addon, own the build.
const portable = process.env.RUST_ENUMERATOR_PORTABLE === "1";
const allowAvx512 = process.env.RUST_ENUMERATOR_ALLOW_AVX512 === "1";
const existingRustFlags = (process.env.RUSTFLAGS ?? "").trim();
const hasTargetCpu = /(?:^|\s)(?:-C\s*target-cpu=|-Ctarget-cpu=)/.test(existingRustFlags);
const hasTargetFeature = /(?:^|\s)(?:-C\s*target-feature=|-Ctarget-feature=)/.test(existingRustFlags);
// On Intel Sapphire Rapids (e.g. GCP c3-standard-8-lssd), LLVM's AVX-512 SLP vectorizer
// over-vectorizes scalar keccak_f1600 / keccak_p into ZMM shuffles (2x REVM/Keccak slowdown).
// Disabling avx512f keeps AVX2/BMI2/ADX/native scheduling while yielding +15.5% REVM speedup.
const disableAvx512 = process.arch === "x64" && !allowAvx512 && !hasTargetFeature;
const nativeFlags = disableAvx512 ? "-C target-cpu=native -C target-feature=-avx512f" : "-C target-cpu=native";
const rustFlags = !portable && !hasTargetCpu
  ? [existingRustFlags, nativeFlags].filter(Boolean).join(" ")
  : existingRustFlags;
const env = {
  ...process.env,
  CARGO_TARGET_DIR: join(RUST_ENUMERATOR_ROOT, "target"),
  ...(rustFlags ? { RUSTFLAGS: rustFlags } : {}),
};
// Record non-baseline x86_64 Linux `/proc/cpuinfo` flags actually enabled by RUSTFLAGS
// so startup artifact verification fails closed instead of hitting an uncatchable SIGILL
// if a native binary is ever copied onto a weaker CPU family.
const RUST_FEATURE_TO_CPUINFO = {
  avx2: "avx2",
  bmi1: "bmi1",
  bmi2: "bmi2",
  adx: "adx",
  fma: "fma",
  sha: "sha_ni",
  gfni: "gfni",
  vaes: "vaes",
  vpclmulqdq: "vpclmulqdq",
  avxvnni: "avx_vnni",
  avx512f: "avx512f",
};
let requiredCpuFlags = [];
if (!portable && process.arch === "x64") {
  const rustcArgs = ["--print", "cfg", ...(rustFlags ? rustFlags.split(/\s+/).filter(Boolean) : [])];
  const cfgOut = execFileSync("rustc", rustcArgs, { encoding: "utf8" });
  const flagSet = new Set();
  for (const m of cfgOut.matchAll(/^target_feature="([^"]+)"$/gm)) {
    const mapped = RUST_FEATURE_TO_CPUINFO[m[1]];
    if (mapped) flagSet.add(mapped);
  }
  requiredCpuFlags = [...flagSet].sort();
}
execFileSync("cargo", ["build", "--release", "--locked", "--target", host, "--manifest-path", join(RUST_ENUMERATOR_ROOT, "Cargo.toml")], { env, stdio: "inherit" });
if (rustEnumerationSourceHash() !== sourceSha256) throw new Error("Rust enumeration source changed during build");
const library = process.platform === "darwin" ? "libblockscan_enumerator.dylib"
  : process.platform === "win32" ? "blockscan_enumerator.dll" : "libblockscan_enumerator.so";
copyFileSync(join(RUST_ENUMERATOR_ROOT, "target", host, "release", library), RUST_ENUMERATOR_BINARY);
writeFileSync(RUST_ENUMERATOR_RECEIPT, JSON.stringify({
  apiVersion: RUST_ENUMERATOR_API_VERSION, profile: "release", platform: process.platform, arch: process.arch, target: host,
  targetCpu: portable ? "portable" : hasTargetCpu ? "custom" : disableAvx512 ? "native-no-avx512" : "native",
  requiredCpuFlags,
  rustc: compiler.trim(),
  sourceSha256, binarySha256: enumerationSha256(readFileSync(RUST_ENUMERATOR_BINARY)),
}, null, 2) + "\n");
console.log("Rust enumeration release artifact built and source-bound.");
