import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const owners = "./selector-direct-f3/receipt-call-owners.mjs";
const hexMod = "./selector-discovery/hex.mjs";
const settlementMod = "./selector-discovery/settlement.mjs";
const enginesMod = "./selector-discovery/engines.mjs";
const DECLARATIVE_TYPES = new Set(["eventSwap", "vaultMintBurn", "sameTxCreditPair", "claimTargetSource"]);

async function bytes(dir: URL, name: string) {
  const path = new URL(name, dir);
  if (!(await lstat(path)).isFile()) throw Error("discovery rule source must be a regular file: " + name);
  return readFile(path);
}

// The SQL UDF ships self-contained Family methods. Refuse additional module
// dependencies unless their file bytes are explicitly sealed below.
function selfContained(code: string) {
  if (/\b(?:import|require)\b|\bexport\s*(?:\*|\{[^}]*\}\s*from\b)/.test(code)) {
    throw Error("unsealed selector discovery module dependency");
  }
}

function stripAllowedImports(code: string, patterns: readonly RegExp[], label: string): string {
  let rest = code;
  for (const re of patterns) {
    if (!re.test(rest)) throw Error(`discovery ${label} dependency differs`);
    rest = rest.replace(re, "");
  }
  return rest;
}

const KERNEL_IMPORTS = [
  /^import\s*\{[^}]+\}\s*from\s*['"]\.\/selector-direct-f3\/receipt-call-owners\.mjs['"];?/m,
  /^import\s*\*\s*as\s+hex\s+from\s*['"]\.\/selector-discovery\/hex\.mjs['"];?/m,
  /^import\s*\{[^}]+\}\s*from\s*['"]\.\/selector-discovery\/settlement\.mjs['"];?/m,
  /^import\s*\{[^}]+\}\s*from\s*['"]\.\/selector-discovery\/engines\.mjs['"];?/m,
];

const SETTLEMENT_IMPORTS = [
  /^import\s*\{[^}]+\}\s*from\s*['"]\.\/hex\.mjs['"];?/m,
];

const ENGINES_IMPORTS = [
  /^import\s*\{[^}]+\}\s*from\s*['"]\.\/hex\.mjs['"];?/m,
  /^import\s*\{[^}]+\}\s*from\s*['"]\.\/settlement\.mjs['"];?/m,
];

/** Both inputs are fixed release directories (URLs ending in '/'), never
 * paths from the SQL table. Does not import or execute any discovery code. */
export async function readSelectorDiscoveryRuleHash(familyDirectory: URL, scriptsDirectory: URL): Promise<string> {
  if (![familyDirectory, scriptsDirectory].every(p => p.protocol === "file:" && p.pathname.endsWith("/"))) {
    throw Error("discovery rule hash requires release directories");
  }
  const [rule, common, hexBytes, settlementBytes, enginesBytes, owner] = await Promise.all([
    bytes(familyDirectory, "edge-discovery.json"),
    bytes(scriptsDirectory, "selector-family-event-discovery.mjs"),
    bytes(scriptsDirectory, hexMod),
    bytes(scriptsDirectory, settlementMod),
    bytes(scriptsDirectory, enginesMod),
    bytes(scriptsDirectory, owners),
  ]);
  const parsed = JSON.parse(rule.toString("utf8")) as { type?: unknown; source?: { allowance?: unknown } };
  if (parsed.source?.allowance !== undefined) {
    throw Error("allowance smuggling is forbidden in selector discovery v2");
  }
  const type = parsed.type;
  let family: Buffer | null = null;
  if (type === "familyModule") {
    family = await bytes(familyDirectory, "discover.mjs");
    selfContained(family.toString("utf8"));
  } else if (typeof type === "string" && DECLARATIVE_TYPES.has(type)) {
    if (existsSync(new URL("discover.mjs", familyDirectory))) {
      throw Error("declarative selector discovery rule must not retain orphan discover.mjs");
    }
  } else {
    throw Error("unsupported selector discovery rule kind");
  }

  selfContained(owner.toString("utf8"));
  selfContained(hexBytes.toString("utf8"));
  selfContained(stripAllowedImports(settlementBytes.toString("utf8"), SETTLEMENT_IMPORTS, "settlement"));
  selfContained(stripAllowedImports(enginesBytes.toString("utf8"), ENGINES_IMPORTS, "engines"));
  selfContained(stripAllowedImports(common.toString("utf8"), KERNEL_IMPORTS, "kernel"));

  return sha(
    JSON.stringify([
      "selector-source-discovery/v2",
      sha(rule),
      family ? sha(family) : null,
      sha(common),
      sha(hexBytes),
      sha(settlementBytes),
      sha(enginesBytes),
      sha(owner),
    ]),
  );
}
