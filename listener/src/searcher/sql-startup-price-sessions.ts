import assert from "node:assert/strict";
import type {RuntimeAmountLeg} from "../adapters/runtime-amount-program.js";
import type {CanonicalSource} from "./venues/adapter-request-program.js";
import type {TokenEdge} from "./planner/token-graph.js";
import type {StartupQuoteLegSession} from "./blockscan-startup-execution-preflight.js";
import {blockScanEdgeKey} from "./venues/blockscan-state-capability.js";
import { defaultProgramBindingStore } from "./venues/selector-program-bindings.js";

export interface SqlStartupPriceTrials {
  readonly ids:ReadonlySet<string>;
  /** Lazy source-template variant IDs per SQL leg, resolved via paidAliases after strict prepareQuote. */
  readonly templateVariants?:ReadonlyMap<string,string | readonly string[]>;
  /** True when the edge's declared immutable static topology calls are all cached on disk (0-RPC compile). */
  isCachedStaticTopologyEdge?(id:string):boolean;
  /** Optional wave-lazy classifier for 0-RPC direct trial candidates before strict authority runs. */
  prepareQuote?(ids:ReadonlySet<string>,source:CanonicalSource):Promise<void>|void;
  /** Quotes, not execution authorities. Recompile for this source/executor. */
  atSource(id:string,source:CanonicalSource):{
    readonly tokenIn:string;readonly tokenOut:string;readonly complete:boolean;
    readonly programs:ReadonlyMap<string,RuntimeAmountLeg>;
  };
}

/** The strict provider remains the owner of execution authority. Direct SQL
 * programs are private to the startup simulation and cannot build/send trades. */
export function startupPriceSessions(input:{
  source:CanonicalSource; executor:string; trials?:SqlStartupPriceTrials;
  strict:{prepareQuote(ids:ReadonlySet<string>):Promise<void>;prepareInnerQuote?(ids:ReadonlySet<string>):Promise<void>|void;sessionFor(edge:TokenEdge):StartupQuoteLegSession};
}):{prepareQuote(ids:ReadonlySet<string>):Promise<void>; prepareInnerQuote(ids:ReadonlySet<string>):Promise<void>|void; sessionFor(edge:TokenEdge):StartupQuoteLegSession}{
  const {strict,trials}=input;
  if(!trials)return {
    ...strict,
    prepareInnerQuote:strict.prepareInnerQuote
      ?(ids:ReadonlySet<string>)=>strict.prepareInnerQuote!(ids)
      :(ids:ReadonlySet<string>)=>strict.prepareQuote(ids),
  };
  const directSessions=new Map<string,StartupQuoteLegSession>();
  const templateSessions=new Map<string,StartupQuoteLegSession>();
  const preparedStrictIds=new Set<string>();
  const AUTHORITY_CHUNK_SIZE=4000;
  const prepareQuote=async(ids:ReadonlySet<string>):Promise<void>=>{
    const prep=trials.prepareQuote?.(ids,input.source);
    if(prep&&typeof (prep as Promise<void>).then==="function")await prep;
    const required:string[]=[];
    for(const id of ids){
      if(!trials.ids.has(id)&&!preparedStrictIds.has(id))required.push(id);
    }
    if(required.length===0)return;
    for(let i=0;i<required.length;i+=AUTHORITY_CHUNK_SIZE){
      const slice=required.slice(i,i+AUTHORITY_CHUNK_SIZE);
      await strict.prepareQuote(new Set(slice));
      for(const id of slice)preparedStrictIds.add(id);
    }
  };
  return {
    prepareQuote,
    prepareInnerQuote:(ids)=>{
      for(const id of ids){
        if(!trials.ids.has(id)&&!preparedStrictIds.has(id)){
          return prepareQuote(ids);
        }
      }
    },
    sessionFor:(edge)=>{
      const id=blockScanEdgeKey(edge);
      if(!trials.ids.has(id)){
        const rawVariants=trials.templateVariants?.get(id);
        const candidateVariants=rawVariants===undefined?[]:typeof rawVariants==="string"?[rawVariants]:rawVariants;
        if(!candidateVariants.length)return strict.sessionFor(edge);
        const cached=templateSessions.get(id);if(cached)return cached;
        const underlying=strict.sessionFor(edge);
        const activeVariants=(e:TokenEdge):readonly string[]=>{
          const bound=underlying.executionVariantIds?.(e)??[];
          if(!bound.length)return [];
          if(!underlying.ownsExecutionVariant)return candidateVariants;
          return candidateVariants.filter(v=>underlying.ownsExecutionVariant!(e,v));
        };
        const wrapped:StartupQuoteLegSession={
          executionVariantIds:(e)=>activeVariants(e),
          buildRuntimeAmountLeg:(req)=>{
            const active=activeVariants(req.edge);
            const targetVariant=req.variantId??(active.length===1?active[0]:undefined);
            if(targetVariant===undefined)return null;
            if(underlying.ownsExecutionVariant&&!underlying.ownsExecutionVariant(req.edge,targetVariant))return null;
            return underlying.buildRuntimeAmountLeg({
              ...req,
              variantId:targetVariant,
            });
          },
          confirmExecutionVariant:(e,variant)=>{
            underlying.confirmExecutionVariant(e,variant);
            if(candidateVariants.length>1&&variant.startsWith("sql-source-template:v1:")){
              defaultProgramBindingStore.bind(blockScanEdgeKey(e),`parameters:${variant.slice("sql-source-template:v1:".length)}`);
            }
          },
          ...(underlying.ownsExecutionVariant?{ownsExecutionVariant:(e,v)=>underlying.ownsExecutionVariant!(e,v)}:{}),
          ...(underlying.hasUnresolvedVariants?{hasUnresolvedVariants:(e)=>underlying.hasUnresolvedVariants!(e)}:{}),
        };
        templateSessions.set(id,wrapped);
        return wrapped;
      }
      const old=directSessions.get(id);if(old)return old;
      const current=trials.atSource(id,input.source);
      assert(edge.tokenIn.toLowerCase()===current.tokenIn&&edge.tokenOut.toLowerCase()===current.tokenOut,"SQL trial graph differs from edge");
      const check=(requested:TokenEdge)=>assert(requested===edge,"SQL price session belongs to another edge");
      const owned=(variantId?:string)=>variantId?current.programs.get(variantId):undefined;
      const result:StartupQuoteLegSession={
        executionVariantIds:(e)=>{check(e);return [...current.programs.keys()];},
        buildRuntimeAmountLeg:(req)=>{
          check(req.edge);assert(req.executor.toLowerCase()===input.executor.toLowerCase()&&!req.runtimeEvidence.length&&!req.settlement,
            "SQL trial leg is for the configured startup simulation only");
          return owned(req.variantId)??null;
        },
        confirmExecutionVariant:(e,variant)=>{
          check(e);assert(owned(variant),"unrecognized SQL price variant");
          if(current.programs.size>1){
            if(variant.startsWith("sql-trial:v1:")){
              const parts=variant.split(":");
              if(parts[2]&&/^[a-f0-9]{64}$/.test(parts[2])){
                defaultProgramBindingStore.bind(blockScanEdgeKey(e),`parameters:${parts[2]}`);
              }
            }else if(variant.startsWith("sql-source-template:v1:")){
              const hash=variant.slice("sql-source-template:v1:".length);
              if(/^[a-f0-9]{64}$/.test(hash)){
                defaultProgramBindingStore.bind(blockScanEdgeKey(e),`parameters:${hash}`);
              }
            }
          }
        },
        hasUnresolvedVariants:(e)=>{check(e);return !current.complete;},
      };
      directSessions.set(id,result);return result;
    },
  };
}
