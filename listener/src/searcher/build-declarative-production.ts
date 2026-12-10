import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { readSelectorDiscoveryRuleHash } from "./venues/selector-discovery-rule-hash.js";
import { isDeepStrictEqual } from "node:util";
import { compileSelectorExecutionSource } from "./build-selector-execution-source.js";
import type { FamilyDomain } from "./venues/adapter-family-plugin.js";
import { selectorNativeFamilyId } from "./venues/selector-native-definition.js";
import { selectorNativeFundingFamilyId } from "./venues/selector-native-funding-definition.js";
import { selectorNativeCreditFamilyId } from "./venues/selector-native-credit-definition.js";
import { selectorNativeClaimFamilyId } from "./venues/selector-native-claim-definition.js";
import { normalizeSelectorFamilyDefinition } from "./venues/selector-family-definition.js";
import { productionFamilySourceDirectory } from "./venues/production-families/tracked-sources.js";

const MARKER = "// Generated from selector-native JSON. Do not edit.";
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
      : doc.domain === "claim" ? selectorNativeClaimFamilyId(doc)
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
}): Promise<ReadonlyMap<string, DeclarativeProductionEntry>> {
  const root = resolve(input.rootDirectory), sourceRoot = resolve(root, "src");
  const registry = resolve(sourceRoot, "searcher/venues/selector-native");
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
  async function regularIfPresent(path:string) {
    try{await regular(path);return true;}
    catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return false;throw e;}
  }
  for (const item of directories.sort((a,b) => a.name.localeCompare(b.name))) {
    if (!item.isDirectory() || !item.name.endsWith("-family")) continue;
    const definitionFile = resolve(registry, item.name, `${item.name.slice(0,-7)}.json`);
    const authorFile=resolve(dirname(definitionFile),"execution.source.json");
    const identityFile=resolve(dirname(definitionFile),"identity.source.json");
    const oracleFile=resolve(dirname(definitionFile),"oracle.json");
    const hasIdentity=await regularIfPresent(identityFile);
    const hasOracle=await regularIfPresent(oracleFile);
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
      const declaresOracle=Array.isArray(execSrc?.state?.on)&&execSrc.state.on.includes("oracle");
      if(hasOracle!==declaresOracle)
        throw Error("selector oracle.json presence differs from execution.source.json state.on 'oracle': "+dir);
      const built=compileSelectorExecutionSource(execSrc,ruleHash,
        hasIdentity?JSON.parse(await readFile(identityFile,"utf8")):undefined,
        programSources,
        hasOracle?JSON.parse(await readFile(oracleFile,"utf8")):null);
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
      if(hasOracle)throw Error("oracle.json requires its matching execution.source.json with state.on 'oracle'");
      await regular(definitionFile);
      const rawDoc=JSON.parse(await readFile(definitionFile,"utf8"));
      if((rawDoc as any)?.directState||(rawDoc as any)?.programs?.some((p:any)=>p.type!==undefined))
        throw Error('source-owned generated programs cannot replace missing authored source files');
      document=rawDoc;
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
