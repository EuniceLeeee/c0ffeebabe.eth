import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readSelectorDiscoveryRuleHash } from "./venues/selector-discovery-rule-hash.js";
import { isDeepStrictEqual } from "node:util";
import { compileSelectorExecutionSource, compileTouchedSource } from "./build-selector-execution-source.js";
import type { FamilyDomain } from "./venues/adapter-family-plugin.js";
import { selectorNativeFamilyId } from "./venues/selector-native-definition.js";
import { selectorNativeFundingFamilyId } from "./venues/selector-native-funding-definition.js";
import { selectorNativeCreditFamilyId } from "./venues/selector-native-credit-definition.js";
import { normalizeSelectorFamilyDefinition } from "./venues/selector-family-definition.js";
import { productionFamilySourceDirectory } from "./venues/production-families/tracked-sources.js";

const MARKER = "// Generated from selector-native JSON. Do not edit.";
const REPO_SELECTOR_NATIVE_REGISTRY = resolve(dirname(fileURLToPath(import.meta.url)), "venues/selector-native");

/**
 * Explicitly frozen historical single-file (`selector-<hex>.json` without `execution.source.json`)
 * family directories. Shrink-only ratchet: NEVER add new families here.
 * Every new `swap` / `protocol` / `credit` / `claim` family MUST be authored as the unified
 * 4-file source bundle (`execution.source.json`, `identity.source.json`, `programs/*.program.json`,
 * `edge-discovery.json`) compiled through `compileSelectorExecutionSource`.
 * Only `domain === "funding"` (flash-loan infrastructure) is exempt.
 */
export const FROZEN_LEGACY_SINGLE_FILE_FAMILY_DIRS: ReadonlySet<string> = new Set([
  // Legacy credit (7)
  "selector-032d2276-family",
  "selector-10259f26-family",
  "selector-4b3fd148-family",
  "selector-4b8a3529-family",
  "selector-50d8cd4b-family",
  "selector-a415bcad-family",
  "selector-f3fef3a3-family",
  // Legacy protocol (47)
  "selector-013efd8b-family",
  "selector-01ec954a-family",
  "selector-04e45aaf-family",
  "selector-0b0d9c09-family",
  "selector-10d1e85c-family",
  "selector-11da60b4-family",
  "selector-158ef93e-family",
  "selector-1c2a0e40-family",
  "selector-1d6e11f2-family",
  "selector-1e1401f8-family",
  "selector-22109682-family",
  "selector-2adcb0c6-family",
  "selector-38ed1739-family",
  "selector-3bc52842-family",
  "selector-441a3e70-family",
  "selector-4d44e663-family",
  "selector-52180208-family",
  "selector-5c833bfd-family",
  "selector-5cecb5f7-family",
  "selector-66ae5880-family",
  "selector-6b1d4db7-family",
  "selector-6d0cb613-family",
  "selector-73088bf7-family",
  "selector-7c5e9ea4-family",
  "selector-8033d687-family",
  "selector-82ad56cb-family",
  "selector-8433ea22-family",
  "selector-852a12e3-family",
  "selector-867904b4-family",
  "selector-8e65b383-family",
  "selector-91dd7346-family",
  "selector-978d5f79-family",
  "selector-9d2c110c-family",
  "selector-a5841194-family",
  "selector-a9059cbb-family",
  "selector-aa9d21cb-family",
  "selector-adc9772e-family",
  "selector-bd6d894d-family",
  "selector-c2a672e0-family",
  "selector-c6a5026a-family",
  "selector-cb495064-family",
  "selector-cb70e273-family",
  "selector-d0e30db0-family",
  "selector-dfcd412e-family",
  "selector-ee9c79da-family",
  "selector-f3cd914c-family",
  "selector-fa461e33-family",
  // Legacy swap (3)
  "selector-2bfb780c-family",
  "selector-a88f90c1-family",
  "selector-f4d2d412-family",
]);
export interface DeclarativeProductionEntry {
  readonly format: "selector-family/v2";
  readonly definitionFile: string;
  readonly entryFile: string;
  readonly familyId: string;
  readonly domain: FamilyDomain;
  readonly source: string;
  readonly dependencyFiles: readonly string[];
  readonly childFiles: readonly string[];
  readonly ownedActionAdapterIds: readonly string[];
  readonly declaresOracleVictim?: boolean;
  readonly inactiveRuntimeModules?: readonly string[];
}
function within(root: string, path: string): string {
  const local = relative(root, path);
  if (!local || local === ".." || local.startsWith(`..${sep}`) || resolve(root, local) !== path)
    throw new Error("selector-native source escapes its root");
  return local.split(sep).join("/");
}
/** The production authoring boundary accepts only self-contained selector data.
 * Legacy root/children, TypeScript binding handlers and compiler fallbacks have
 * no path through this generator. */
export function renderDeclarativeProductionEntry(input: {
  readonly rootDirectory: string;
  readonly productionDirectory?: string;
  readonly definitionFile: string;
  readonly entryFile?: string;
  readonly document: unknown;
}): DeclarativeProductionEntry {
  const root = resolve(input.rootDirectory), sourceRoot = resolve(root, "src");
  const definitionFile = resolve(input.definitionFile);
  within(sourceRoot, definitionFile);
  const doc = normalizeSelectorFamilyDefinition(input.document);
  const funding = doc.domain === "funding";
  const rawDomain: unknown = funding ? "funding" : doc.domain;
  if (rawDomain !== "funding" && rawDomain !== "credit" && rawDomain !== "protocol" && rawDomain !== "swap" && rawDomain !== "claim")
    throw new Error("unsupported selector-native execution domain");
  const domain = rawDomain;
  const familyId = String(
    funding ? selectorNativeFundingFamilyId(doc)
      : doc.domain === "credit" ? selectorNativeCreditFamilyId(doc)
      : selectorNativeFamilyId(doc),
  );
  const moduleFile = resolve(sourceRoot, "searcher/venues/selector-family-module.ts");
  const production = resolve(input.productionDirectory ?? productionFamilySourceDirectory(root));
  within(sourceRoot, production);
  const name = basename(definitionFile, ".json");
  if (!/^selector-[a-z0-9-]+$/.test(name)) throw new Error("selector-native definition requires a selector filename");
  const entryFile = resolve(input.entryFile ?? resolve(production, `${name}.production.ts`));
  if (dirname(entryFile) !== production) throw new Error("production entry must be inside its source directory");
  const modulePath = (path: string) => {
    const local = relative(dirname(entryFile), path).split(sep).join("/");
    return local.startsWith(".") ? local : `./${local}`;
  };
  const source = [MARKER,
    `// Definition: ${within(root, definitionFile)}`,
    '// Regenerate with: npm run family-capability-manifest:generate',
    `import { defineSelectorFamilyModule } from ${JSON.stringify(modulePath(moduleFile).replace(/\.ts$/, ".js"))};`,
    `import definition from ${JSON.stringify(modulePath(definitionFile))};`, "",
    `export const selectorFamilyModule = defineSelectorFamilyModule(definition);`, "",
  ].join("\n");
  return Object.freeze({ format: "selector-family/v2", definitionFile, entryFile, familyId, domain, source,
    dependencyFiles: Object.freeze([definitionFile, moduleFile]), childFiles: Object.freeze([]),
    ownedActionAdapterIds: Object.freeze([`${familyId}:call`]),
  });
}
/** Build-time scan of the sole authored execution registry. A stale or foreign
 * production entry is an error; generation never re-enables a retired adapter. */
export async function syncDeclarativeProductionEntries(input: {
  readonly rootDirectory: string;
  readonly productionDirectory?: string;
  readonly mode: "write" | "check";
  /** Enforce the shrink-only legacy single-file freeze (defaults to true for the real repo registry). */
  readonly enforceSourceAuthored?: boolean;
}): Promise<ReadonlyMap<string, DeclarativeProductionEntry>> {
  const root = resolve(input.rootDirectory), sourceRoot = resolve(root, "src");
  const registry = resolve(sourceRoot, "searcher/venues/selector-native");
  const enforceFrozenLegacy =
    input.enforceSourceAuthored ?? (registry === REPO_SELECTOR_NATIVE_REGISTRY);
  const production = resolve(input.productionDirectory ?? productionFamilySourceDirectory(root));
  const entries = new Map<string, DeclarativeProductionEntry>(), ids = new Set<string>();
  async function regular(path: string) {
    within(sourceRoot, path);
    let current = path;
    while (current !== sourceRoot) {
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || (current === path ? !stat.isFile() : !stat.isDirectory()))
        throw new Error("selector-native source must use regular files and directories");
      current = dirname(current);
    }
    within(await realpath(sourceRoot), await realpath(path));
  }
  const directories = await readdir(registry, { withFileTypes: true });
  const pendingIr=new Map<string,{bytes:string;missing:boolean}>();
  const retiredSharedTouchedPath = resolve(sourceRoot, "searcher/venues/shared-touched.json");
  if (await regularIfPresent(retiredSharedTouchedPath)) {
    throw new Error(
      "retired venues/shared-touched.json is forbidden; every selector family must declare its own touched.json",
    );
  }
  async function regularIfPresent(path:string) {
    try{await regular(path);return true;}
    catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return false;throw e;}
  }
  for (const item of directories.sort((a,b) => a.name.localeCompare(b.name))) {
    if (!item.isDirectory() || !item.name.endsWith("-family")) continue;
    const definitionFile = resolve(registry, item.name, `${item.name.slice(0,-7)}.json`);
    const authorFile=resolve(dirname(definitionFile),"execution.source.json");
    const identityFile=resolve(dirname(definitionFile),"identity.source.json");
    const retiredOracleFile=resolve(dirname(definitionFile),"oracle.json");
    const touchedFile=resolve(dirname(definitionFile),"touched.json");
    if(await regularIfPresent(retiredOracleFile))
      throw Error("retired oracle.json is forbidden; migrate to touched.json: "+retiredOracleFile);
    const hasIdentity=await regularIfPresent(identityFile);
    const hasTouched=await regularIfPresent(touchedFile);
    let document:unknown;
    if(await regularIfPresent(authorFile)){
      if(await regularIfPresent(resolve(dirname(definitionFile),"execution.binding.json")))
        throw Error("ambiguous execution source: remove the retired sibling execution.binding.json");
      const dir=dirname(definitionFile);
      const programsDir=resolve(dir,"programs");
      const programSources:unknown[]=[];
      let hasProgramsDir=false;
      try{
        const st=await lstat(programsDir);
        if(st.isSymbolicLink()||!st.isDirectory())throw Error("selector-native programs must be a regular directory: "+programsDir);
        within(sourceRoot,programsDir);
        hasProgramsDir=true;
      }catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
      if(hasProgramsDir){
        const files=(await readdir(programsDir)).sort((a,b)=>a.localeCompare(b));
        if(!files.length)throw Error("empty programs/ directory: "+programsDir);
        for(const name of files){
          if(!name.endsWith(".program.json"))throw Error("unexpected file in programs/: "+resolve(programsDir,name));
          const pFile=resolve(programsDir,name);
          await regular(pFile);
          const parsed=JSON.parse(await readFile(pFile,"utf8"));
          if(`${parsed?.id}.program.json`!==name)throw Error(`program id ${parsed?.id} differs from filename ${name}`);
          programSources.push(parsed);
        }
      }else{
        throw Error("authored execution.source.json requires programs/*.program.json directory: "+dir);
      }
      const ruleHash=await readSelectorDiscoveryRuleHash(pathToFileURL(dir+sep),pathToFileURL(resolve(root,"../scripts")+sep));
      const execSrc=JSON.parse(await readFile(authorFile,"utf8"));
      const touchedSrc=hasTouched?JSON.parse(await readFile(touchedFile,"utf8")):null;
      const declaresOracle=Array.isArray(execSrc?.state?.on)&&execSrc.state.on.includes("oracle");
      const hasProbes=Boolean(touchedSrc&&typeof touchedSrc==="object"&&Array.isArray(touchedSrc.probes)&&touchedSrc.probes.length>0);
      if(hasProbes!==declaresOracle)
        throw Error("selector touched.json probes presence differs from execution.source.json state.on 'oracle': "+dir);
      const built=compileSelectorExecutionSource(execSrc,ruleHash,
        hasIdentity?JSON.parse(await readFile(identityFile,"utf8")):undefined,
        programSources,
        touchedSrc);
      if(item.name!=="selector-"+built.selector.slice(2)+"-family")throw Error("selector execution.source.json directory differs from selector");
      const present=await regularIfPresent(definitionFile);
      const existing=present?JSON.parse(await readFile(definitionFile,"utf8")):undefined;
      let normalizedMismatch=false;
      if(present){
        try{
          normalizedMismatch=JSON.stringify(normalizeSelectorFamilyDefinition(existing))!==JSON.stringify(normalizeSelectorFamilyDefinition(built));
        }catch{
          normalizedMismatch=true;
        }
      }
      if(!isDeepStrictEqual(existing,built)||normalizedMismatch){
        if(input.mode==="check")throw Error("selector generated execution IR is stale or missing: "+definitionFile);
        pendingIr.set(definitionFile,{bytes:JSON.stringify(built,null,2)+"\n",missing:!present});
      }
      document=built;
    }else{
      if(hasIdentity)throw Error("identity.source.json requires its matching execution.source.json");
      await regular(definitionFile);
      const rawDoc=JSON.parse(await readFile(definitionFile,"utf8"));
      if((rawDoc as any)?.domain==="claim"||Object.hasOwn((rawDoc??{}) as object,"claim"))
        throw Error("domain='claim' must use authored execution.source.json + identity.source.json + programs/*.program.json (single-file claim JSON is forbidden)");
      if(enforceFrozenLegacy&&(rawDoc as any)?.domain!=="funding"&&!FROZEN_LEGACY_SINGLE_FILE_FAMILY_DIRS.has(item.name))
        throw Error(
          `unfrozen single-file ${String((rawDoc as any)?.domain)} family "${item.name}" is forbidden: must author execution.source.json + identity.source.json + programs/*.program.json + edge-discovery.json`,
        );
      if((rawDoc as any)?.directState||(rawDoc as any)?.programs?.some((p:any)=>p.type!==undefined))
        throw Error('source-owned generated programs cannot replace missing authored source files');
      if(hasTouched){
        const touchedSrc=JSON.parse(await readFile(touchedFile,"utf8"));
        const compiledTouched=compileTouchedSource(touchedSrc,{selector:(rawDoc as any)?.selector});
        const {oracleTouch:_prevOracle,touchedScopes:_prevScopes,...baseDoc}=rawDoc as Record<string,unknown>;
        const built={...baseDoc,...compiledTouched};
        let normalizedMismatch=false;
        try{
          normalizedMismatch=JSON.stringify(normalizeSelectorFamilyDefinition(rawDoc))!==JSON.stringify(normalizeSelectorFamilyDefinition(built));
        }catch{
          normalizedMismatch=true;
        }
        if(!isDeepStrictEqual(rawDoc,built)||normalizedMismatch){
          if(input.mode==="check")throw Error("selector single-file touched IR is stale: "+definitionFile);
          pendingIr.set(definitionFile,{bytes:JSON.stringify(built,null,2)+"\n",missing:false});
        }
        document=built;
      }else{
        if((rawDoc as any)?.oracleTouch!==undefined||(rawDoc as any)?.touchedScopes!==undefined){
          throw Error("selector single-file definition with oracleTouch/touchedScopes requires sibling touched.json: "+definitionFile);
        }
        document=rawDoc;
      }
    }
    const entry = renderDeclarativeProductionEntry({ rootDirectory: root, productionDirectory: production,
      definitionFile, document });
    if (entries.has(entry.entryFile) || ids.has(entry.familyId)) throw new Error("duplicate selector-native family or output entry");
    for (const path of entry.dependencyFiles) if(!pendingIr.get(path)?.missing)await regular(path);
    entries.set(entry.entryFile, entry); ids.add(entry.familyId);
  }
  if (!entries.size) throw new Error("selector-native production catalog is empty");
  await mkdir(production, { recursive: true });
  for (const file of await readdir(production)) {
    if (!file.endsWith(".production.ts")) continue;
    const path = resolve(production, file);
    if (!entries.has(path)) throw new Error(`retired/unregistered production entry must be removed: ${file}`);
  }
  for(const [path,ir] of pendingIr)await writeFile(path,ir.bytes,{flag:ir.missing?"wx":"w"});
  for (const entry of entries.values()) {
    let previous: string | undefined;
    try { await regular(entry.entryFile); previous = await readFile(entry.entryFile, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (previous !== entry.source) {
      if (input.mode === "check") throw new Error(`selector-native production entry missing or stale: ${entry.entryFile}`);
      if (previous !== undefined && !previous.startsWith(MARKER))
        throw new Error(`retired production source must be removed before migration: ${entry.entryFile}`);
      await writeFile(entry.entryFile, entry.source);
    }
  }
  const registryFile = resolve(sourceRoot, "searcher/generated/selector-execution-families.generated.ts");
  const content = '// Generated from selector-native execution declarations. Do not edit.\n' +
    `export const PRODUCTION_SELECTOR_EXECUTION_FAMILY_IDS: readonly string[] = Object.freeze(${JSON.stringify([...entries.values()].map(entry=>entry.familyId).sort(),null,2)});\n`;
  const previous = await readFile(registryFile,"utf8").catch(error=>{if(error.code==="ENOENT")return null;throw error;});
  if (previous !== content) {
    if (input.mode === "check") throw new Error("selector-native family registry is stale");
    await mkdir(dirname(registryFile),{recursive:true}); await writeFile(registryFile,content);
  }
  return entries;
}
