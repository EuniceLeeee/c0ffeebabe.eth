import { FunctionFragment, Interface, MaxUint256, type ParamType, getAddress, getBytes, hexlify, keccak256 } from "ethers";
import { concatBytes, uint256ToBytes } from "../../encoder.js";
import { RuntimeAmountProgram, runtimeProgramScript } from "../../adapters/runtime-amount-program.js";
import type { ActionAdapter, ResolvedPlanNode } from "../../types.js";
import { collectRequestProgramResults, type FundingFamilyPlugin, type FundingExecutionBinding, type FundingSourceDescriptor, type FundingOfferDescriptor, type FundingLiquidityProgramInput } from "./adapter-family-plugin.js";
import type { AdapterRequest, AdapterRequestResult } from "./adapter-request-program.js";
import { bindFamilyOwnedAction } from "./family-owned-action.js";
import { selectorAssetOfferKey, selectorAssetResourceKey } from "./selector-execution-keys.js";
import { compileSelectorNativeFundingDiscovery, normalizeSelectorNativeFundingDefinition, selectorNativeFundingFamilyId,
  selectorFundingInstanceKey, selectorFundingImmutableParameters, encodeSelectorFundingCallData, selectorFundingParameterProjection, selectorFundingValue, selectorFundingReadCall, decodeSelectorFundingRead, fundingUint, freezeFundingData,
  type SelectorFundingRead, type SelectorNativeFundingDefinition, type SelectorNativeFundingCandidate } from "./selector-native-funding-definition.js";
export { validateSelectorNativeFundingDefinition, normalizeSelectorNativeFundingDefinition, selectorNativeFundingFamilyId } from "./selector-native-funding-definition.js";

export interface SelectorFundingSource extends FundingSourceDescriptor {
  readonly binding: FundingExecutionBinding;
  readonly liquidityHolder: string;
  readonly liquidityResourceKey: string;
}
interface FundingEvidence { readonly offers: readonly FundingOfferDescriptor[] }
const MAX=(1n<<256n)-1n;
const normalizedAddressCache = new Map<string, string>();
const address=(x:string)=>{
  const hit = normalizedAddressCache.get(x);
  if (hit !== undefined) return hit;
  const norm = getAddress(x).toLowerCase();
  if (normalizedAddressCache.size >= 4096) normalizedAddressCache.clear();
  normalizedAddressCache.set(x, norm);
  normalizedAddressCache.set(norm, norm);
  return norm;
};
const ZERO_PAD_32 = new Uint8Array(32);
const fail=(why:string):never=>{throw new Error(`selector funding: ${why}`);};
interface IndexedResults {
  readonly byId: ReadonlyMap<string, { count: number; item: AdapterRequestResult }>;
}
function indexResults(results: readonly AdapterRequestResult[]): IndexedResults {
  const byId = new Map<string, { count: number; item: AdapterRequestResult }>();
  for (const r of results) {
    const prev = byId.get(r.id);
    if (prev) prev.count++;
    else byId.set(r.id, { count: 1, item: r });
  }
  return { byId };
}
function lookupResult(indexed: IndexedResults, id: string): string {
  const found = indexed.byId.get(id);
  if (!found || found.count !== 1 || !found.item.ok || found.item.completion !== "returned") return fail(`unresolved read ${id}`);
  return (found.item as Extract<AdapterRequestResult, { ok: true }>).data;
}
/** Fee is evaluated for the selected amount, never reused from a probe amount. */
export function selectorFundingFee(offer: Pick<FundingOfferDescriptor,"fee"|"feeRate"|"feeScale">, amount:bigint):bigint {
  fundingUint(amount);fundingUint(offer.fee,"flat fee");
  const rate=offer.feeRate??0n,scale=offer.feeScale??1n;fundingUint(rate,"fee rate");fundingUint(scale,"fee scale");
  if(scale===0n || rate>scale)fail("fee ratio out of range");
  const product=amount*rate;if(product>MAX)fail("fee multiplication overflow");
  const fee=offer.fee+(product===0n?0n:(product-1n)/scale+1n);fundingUint(fee,"fee result");return fee;
}
function prepareDataOffsetHead(fn: FunctionFragment, index: number): number {
  if(fn.inputs[index]?.type!=="bytes")fail("callback bytes ABI");
  const dynamic=(parameter:ParamType):boolean=>parameter.type==="bytes" || parameter.type==="string" ||
    parameter.baseType==="array" && (parameter.arrayLength===-1 || dynamic(parameter.arrayChildren!)) ||
    parameter.baseType==="tuple" && parameter.components!.some(dynamic);
  const words=(parameter:ParamType):number=>dynamic(parameter)?1:parameter.baseType==="tuple"?parameter.components!.reduce((sum,item)=>sum+words(item),0):
    parameter.baseType==="array"?parameter.arrayLength!*words(parameter.arrayChildren!):1;
  const head=4+32*fn.inputs.slice(0,index).reduce((sum,item)=>sum+words(item),0);
  if(!Number.isSafeInteger(head)||head<4)fail("callback ABI head bounds");
  return head;
}
function readDataOffsetFromBytes(head: number, bytes: Uint8Array): number {
  if(head+32>bytes.length)fail("callback ABI head bounds");
  // Any valid calldata offset fits in uint32; verify leading 26 bytes are zero
  // (exact safe-integer guard up to 2^48-1 without slice/hexlify/BigInt).
  for(let i=head;i<head+26;i++){
    if(bytes[i]!==0)fail("callback payload bounds");
  }
  let offset=0;
  for(let i=head+26;i<head+32;i++){
    offset=offset*256+bytes[i]!;
  }
  const start=4+offset+32;if(!Number.isSafeInteger(start)||start<36||start>bytes.length)fail("callback payload bounds");return start;
}
const ETH_CALL_REQUIREMENTS = Object.freeze({ transports: Object.freeze(["eth-call" as const]) });
const HEX_DATA_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
function fastBytes(data: string): Uint8Array {
  if (HEX_DATA_RE.test(data)) return Buffer.from(data.slice(2), "hex");
  return getBytes(data);
}
function readRequest(read:SelectorFundingRead,id:string,env:Record<string,unknown>):AdapterRequest {
  return Object.freeze({id,kind:"eth-call" as const,...selectorFundingReadCall(read,env),completion:"return-data" as const});
}
function env(source:SelectorFundingSource):Record<string,unknown> {return {provider:source.provider,tokenIn:source.asset,args:source.binding.arguments??[]};}
function feeReadId(source:SelectorFundingSource,index:number){return `${source.fundingId}:fee:${index}`;}
function validateBinding(binding:FundingExecutionBinding,definition:SelectorNativeFundingDefinition,canonicalSig:string,expectedFamilyId:string):FundingExecutionBinding {
  if(!binding || address(binding.provider)==="0x0000000000000000000000000000000000000000" || binding.tokenId!==undefined)fail("ERC20 funding resource binding required");
  if(selectorNativeFundingFamilyId(binding)!==expectedFamilyId)fail("binding selector/ABI differs");
  if(selectorFundingInstanceKey(binding)!==selectorFundingInstanceKey({...binding,
    immutableParameters:selectorFundingImmutableParameters(definition,binding.arguments??[])}))fail("bound ABI arguments differ from instance key");
  return freezeFundingData({...binding,provider:address(binding.provider),asset:address(binding.asset),signature:canonicalSig,selector:binding.selector.toLowerCase()});
}
export function compileSelectorNativeFundingFamily(raw:unknown):FundingFamilyPlugin<SelectorFundingSource,FundingEvidence,SelectorNativeFundingCandidate> {
  const definition=normalizeSelectorNativeFundingDefinition(raw),{manifest,discovery}=compileSelectorNativeFundingDiscovery(definition),id=manifest.familyId,actionId=manifest.ownedActionAdapterIds[0]!;
  const entryFn=FunctionFragment.from(definition.signature),canonicalEntrySig=entryFn.format("sighash");
  const cbFn=FunctionFragment.from(definition.execution.callback.signature),cbAbi=new Interface([cbFn]),cbSelectorBigInt=BigInt(cbFn.selector);
  const cbHead=prepareDataOffsetHead(cbFn,definition.execution.callback.dataArgument);
  const projection=selectorFundingParameterProjection(definition);
  const outgoingHead=prepareDataOffsetHead(entryFn,projection.childrenIndex);
  const liqFnSighash=FunctionFragment.from(definition.funding.liquidity.signature).format("sighash");
  const sourceByFrozenBinding=new WeakMap<object,SelectorFundingSource>();
  const requestsByFrozenSource=new WeakMap<object,readonly AdapterRequest[]>();
  const bindingJsonByBinding=new WeakMap<object,string>();
  const sourceByBindingJson=new Map<string,SelectorFundingSource>();
  const computeSource=(rawBinding:FundingExecutionBinding):SelectorFundingSource=>{
    const binding=validateBinding(rawBinding,definition,canonicalEntrySig,id),instance=selectorFundingInstanceKey(binding);
    const environment={provider:binding.provider,tokenIn:binding.asset,args:binding.arguments??[]};
    const read=selectorFundingReadCall(definition.funding.liquidity,environment);
    // The supported liquidity primitive is a declared ERC20 holder balance.
    if(liqFnSighash!=="balanceOf(address)" || address(read.to)!==binding.asset || definition.funding.liquidity.result!==0)fail("liquidity must declare the borrowed ERC20 holder balance");
    const holder=address(String(selectorFundingValue(definition.funding.liquidity.args[0]!,environment)));
    const resourceKey=selectorAssetResourceKey({chainId:binding.chainId,target:holder},{address:binding.asset});
    const fundingId=selectorAssetOfferKey(instance,{address:binding.asset});
    return freezeFundingData({binding,provider:binding.provider,asset:binding.asset,liquidityHolder:holder,liquidityResourceKey:resourceKey,
      instanceKey:instance,fundingId,stateKey:fundingId,requiredReadKeys:["balance",...(definition.funding.fee.kind==="rate"?["fee"]:[])]});
  };
  const sourceFor=(rawBinding:FundingExecutionBinding):SelectorFundingSource=>{
    const cacheable=Boolean(rawBinding && typeof rawBinding==="object" && Object.isFrozen(rawBinding) &&
      (rawBinding.arguments===undefined || Object.isFrozen(rawBinding.arguments)) &&
      (rawBinding.immutableParameters===undefined || Object.isFrozen(rawBinding.immutableParameters)));
    if(cacheable){
      const hit=sourceByFrozenBinding.get(rawBinding);
      if(hit)return hit;
      const built=computeSource(rawBinding);
      sourceByFrozenBinding.set(rawBinding,built);
      sourceByFrozenBinding.set(built.binding,built);
      return built;
    }
    return computeSource(rawBinding);
  };
  const offerBinding=(offer:FundingOfferDescriptor):SelectorFundingSource=>{
    if(!offer.binding)fail("offer requires provider binding");const source=sourceFor(offer.binding!);
    if(source.fundingId!==offer.fundingId || source.liquidityResourceKey!==offer.liquidityResourceKey || source.liquidityHolder!==offer.liquidityHolder ||
       source.asset!==address(offer.asset) || offer.actionAdapterId!==actionId)fail("offer resource escaped family");return source;
  };
  const repaymentForSource=(source:SelectorFundingSource,offer:FundingOfferDescriptor,amount:bigint)=>{
    fundingUint(amount);if(amount===0n||amount>offer.maxBorrow)fail("repayment amount outside current offer");
    const owed=amount+selectorFundingFee(offer,amount);fundingUint(owed,"repayment");
    const node:ResolvedPlanNode=definition.execution.repayment.mode==="transfer"?{adapterId:"erc20-transfer",target:offer.asset,tokenIn:offer.asset,tokenOut:offer.asset,amount:owed,params:{to:source.provider,amount:owed},children:[]}:
      {adapterId:"erc20-approve",target:offer.asset,tokenIn:offer.asset,tokenOut:offer.asset,amount:MaxUint256,params:{spender:source.provider,amount:MaxUint256,minimumAllowance:owed},children:[]};
    return freezeFundingData({requirements:[],nodes:[node]});
  };
  const repayment=(offer:FundingOfferDescriptor,amount:bigint)=>repaymentForSource(offerBinding(offer),offer,amount);
  const sourceForNode=(node:ResolvedPlanNode):SelectorFundingSource=>{
    if(node.adapterId!==actionId || node.tokenIn!==node.tokenOut)fail("funding root action/asset");
    const rawJson=String(node.params.fundingBinding);
    let source=sourceByBindingJson.get(rawJson);
    if(!source){
      source=computeSource(JSON.parse(rawJson));
      if(sourceByBindingJson.size>=2048)sourceByBindingJson.clear();
      sourceByBindingJson.set(rawJson,source);
    }
    const binding=source.binding;
    if(address(node.target)!==binding.provider || address(node.tokenIn)!==binding.asset ||
       node.params.fundingId!==source.fundingId || node.params.fundingResourceKey!==source.liquidityResourceKey)fail("encoded root resource differs");
    fundingUint(node.amount);if(node.amount===0n)fail("funding root amount must be positive");return source;
  };
  const action:ActionAdapter={id:actionId,isWrapper:true,field2Offset:null,
    encode(node,executor,children){
      const binding=sourceForNode(node).binding;
      const fee=selectorFundingFee({fee:fundingUint(node.params.fee),feeRate:fundingUint(node.params.feeRate??"0"),feeScale:fundingUint(node.params.feeScale??"1")},node.amount);
      const execAddr=address(executor);
      const environment={provider:binding.provider,tokenIn:binding.asset,args:binding.arguments??[],executor:execAddr,amountIn:node.amount,fee,children:"0x"};
      const expected=cbAbi.encodeFunctionData(cbFn,definition.execution.callback.args.map(x=>selectorFundingValue(x,environment)));
      const prefix=fastBytes(expected),incoming=readDataOffsetFromBytes(cbHead,prefix);
      // Authenticate ABI selector, all array heads/lengths and the borrowed asset,
      // amount and fee before invoking any child. VM authenticates sender/payload.
      const guard=new RuntimeAmountProgram().calldata(1,0).constant(2,224n).math("shr",1,1,2).constant(2,cbSelectorBigInt).equal(1,2);
      for(let offset=4;offset<incoming-32;offset+=32){
        let word=0n;
        for(let b=0;b<32;b++)word=(word<<8n)|BigInt(prefix[offset+b]!);
        guard.calldata(1,offset).constant(2,word).equal(1,2);
      }
      const payload=concatBytes(runtimeProgramScript(guard.bytes()),children);
      const emptyEntry=fastBytes(encodeSelectorFundingCallData(definition,environment));
      const emptyOutgoing=readDataOffsetFromBytes(outgoingHead,emptyEntry);
      let dataBytes:Uint8Array;
      let outgoing:number;
      if(emptyOutgoing===emptyEntry.length){
        const pad=(32-(payload.length&31))&31;
        dataBytes=concatBytes(
          emptyEntry.subarray(0,emptyOutgoing-32),
          uint256ToBytes(BigInt(payload.length)),
          payload,
          pad===0?new Uint8Array(0):ZERO_PAD_32.subarray(0,pad),
        );
        outgoing=emptyOutgoing;
      }else{
        const data=encodeSelectorFundingCallData(definition,{...environment,children:payload});
        dataBytes=fastBytes(data);
        outgoing=readDataOffsetFromBytes(outgoingHead,dataBytes);
      }
      return runtimeProgramScript(new RuntimeAmountProgram().diagnosticHop(0,keccak256(payload)).call(binding.provider,dataBytes,{callback:{incomingOffset:incoming,outgoingOffset:outgoing}}).bytes());
    },
    matchTrace(_target,selector){return selector.toLowerCase()===definition.selector;},
  };
  const requestsForSource=(source:SelectorFundingSource):readonly AdapterRequest[]=>{
    if(Object.isFrozen(source)){
      const cached=requestsByFrozenSource.get(source);
      if(cached)return cached;
    }
    const validated=sourceFor(source.binding);
    const built=Object.freeze([readRequest(definition.funding.liquidity,`${source.fundingId}:balance`,env(source)),
      ...(definition.funding.fee.kind==="rate"?[readRequest(definition.funding.fee.reads[0]!,feeReadId(source,0),env(source))]:[])]);
    if(Object.isFrozen(source)&&validated.fundingId===source.fundingId&&validated.provider===source.provider&&validated.asset===source.asset){
      requestsByFrozenSource.set(source,built);
    }
    return built;
  };
  const program={
    requirements:()=>ETH_CALL_REQUIREMENTS,
    buildRequests({sources}:FundingLiquidityProgramInput<SelectorFundingSource>){
      if(sources.length===1)return requestsForSource(sources[0]!);
      return sources.flatMap(requestsForSource);
    },
    buildDependentProgram({programInput,completedRound,initialResults,priorEvidence}:{programInput:FundingLiquidityProgramInput<SelectorFundingSource>;completedRound:number;initialResults:readonly AdapterRequestResult[];priorEvidence:readonly unknown[]}){
      if(definition.funding.fee.kind!=="rate" || completedRound+1>=definition.funding.fee.reads.length)return null;
      const indexed=indexResults(collectRequestProgramResults(initialResults,priorEvidence)), index=completedRound+1;
      const requests=programInput.sources.map(source=>{
        const previous=decodeSelectorFundingRead(definition.funding.fee.kind==="rate"?definition.funding.fee.reads[index-1]!:definition.funding.liquidity,lookupResult(indexed,feeReadId(source,index-1)));
        return readRequest((definition.funding.fee as Extract<SelectorNativeFundingDefinition["funding"]["fee"],{kind:"rate"}>).reads[index]!,feeReadId(source,index),{...env(source),previous});
      });
      return {requirements:{transports:["eth-call" as const]},requests,decode:(results:readonly AdapterRequestResult[])=>({results})};
    },
    decode({programInput,results}:{programInput:FundingLiquidityProgramInput<SelectorFundingSource>;results:readonly AdapterRequestResult[]}):FundingEvidence {
      const indexed=indexResults(results);
      return freezeFundingData({offers:programInput.sources.map(source=>{
        const maxBorrow=fundingUint(decodeSelectorFundingRead(definition.funding.liquidity,lookupResult(indexed,`${source.fundingId}:balance`))[definition.funding.liquidity.result],"liquidity");
        const fee=definition.funding.fee.kind==="constant"?fundingUint(definition.funding.fee.amount):0n;
        const feeRate=definition.funding.fee.kind==="rate"?fundingUint(decodeSelectorFundingRead(definition.funding.fee.reads.at(-1)!,lookupResult(indexed,feeReadId(source,definition.funding.fee.reads.length-1)))[definition.funding.fee.reads.at(-1)!.result],"fee rate"):0n;
        const feeScale=definition.funding.fee.kind==="rate"?fundingUint(definition.funding.fee.scale):1n;
        if(feeRate>feeScale)fail("current fee exceeds declared scale");
        return {fundingId:source.fundingId,asset:source.asset,binding:source.binding,liquidityHolder:source.liquidityHolder,liquidityResourceKey:source.liquidityResourceKey,maxBorrow,fee,feeRate,feeScale,actionAdapterId:actionId,
          planningPriority:definition.funding.priority?.planning??0,liquidityPriority:definition.funding.priority?.liquidity??0};
      })});
    },
  };
  return {manifest,discovery,capture:{materialize(descriptor){
      if(descriptor.familyId!==id)fail("capture Family binding differs");
      const data=descriptor.opaqueBinding as unknown as {bindings?:readonly FundingExecutionBinding[];amount?:unknown;minProfit?:unknown};
      if(!data||!Array.isArray(data.bindings)||!data.bindings.length)fail("capture requires selector/provider resources");
      const bindings=data.bindings!.map(binding=>sourceFor(binding).binding),assets=[...new Set(bindings.map(binding=>binding.asset))];
      return freezeFundingData({kind:"funding" as const,assets,bindings,amount:fundingUint(data.amount),minProfit:fundingUint(data.minProfit)});
    }},
    actionAdapters:[bindFamilyOwnedAction({action,descriptor:{adapterId:actionId,lineage:id as never,edgeKind:"flash",action:"flash",canSendValue:false,leavesStandingPositionDefault:false}})],
    funding:{liquidity:{
      sources(assets:readonly string[],bindings?:readonly FundingExecutionBinding[]){
        if(!bindings?.length)fail("Ready must retain selector/provider resource bindings");
        const allowed=new Set(assets.map(address)),sources=new Map<string,SelectorFundingSource>(),covered=new Set<string>();
        for(const binding of bindings!){const source=sourceFor(binding);if(allowed.has(source.asset)){sources.set(source.fundingId,source);covered.add(source.asset);}}
        if(covered.size!==allowed.size)fail("Ready omitted requested funding asset");
        return freezeFundingData([...sources.values()].sort((a,b)=>a.fundingId.localeCompare(b.fundingId)));
      },program,
      deriveOffers({evidence,sources}:{evidence:FundingEvidence;sources:readonly SelectorFundingSource[]}){
        if(evidence.offers.some(o=>!sources.some(s=>s.fundingId===o.fundingId)))fail("unknown offer source");return evidence.offers;
      },
    },repayment:{mode:definition.execution.repayment.mode,executionResource({node}){
      const source=sourceForNode(node);
      return freezeFundingData({fundingId:source.fundingId,target:source.provider,liquidityHolder:source.liquidityHolder,
        liquidityResourceKey:source.liquidityResourceKey,asset:source.asset,amount:node.amount});
    },buildRepaymentFragment:({offer,amount})=>repayment(offer,amount),
      buildBorrowFragment({offer,amount,minProfit,children}){
        const source=offerBinding(offer);fundingUint(amount);fundingUint(minProfit);if(amount===0n||amount>offer.maxBorrow)fail("borrow amount outside current offer");
        const nodes=children.flatMap(child=>child.nodes),seen=(node:ResolvedPlanNode):void=>{if(node.params.fundingResourceKey===source.liquidityResourceKey)fail("same physical liquidity cannot be borrowed twice in one envelope");node.children.forEach(seen);};nodes.forEach(seen);
        const debt=amount+selectorFundingFee(offer,amount);fundingUint(debt+minProfit,"repayment and profit floor");
        const tail=repaymentForSource(source,offer,amount),guard:ResolvedPlanNode={adapterId:"assert-balance",target:offer.asset,tokenIn:offer.asset,tokenOut:offer.asset,amount:debt+minProfit,params:{},children:[]};
        let bindingJson=bindingJsonByBinding.get(source.binding);
        if(bindingJson===undefined){bindingJson=JSON.stringify(source.binding);bindingJsonByBinding.set(source.binding,bindingJson);if(sourceByBindingJson.size>=2048)sourceByBindingJson.clear();sourceByBindingJson.set(bindingJson,source);}
        return freezeFundingData({requirements:children.flatMap(c=>c.requirements),nodes:[{adapterId:actionId,target:source.provider,tokenIn:offer.asset,tokenOut:offer.asset,amount,
          params:{fundingBinding:bindingJson,fundingId:source.fundingId,fundingResourceKey:source.liquidityResourceKey,fee:offer.fee,feeRate:offer.feeRate??0n,feeScale:offer.feeScale??1n},
          children:[...nodes,guard,...tail.nodes]}]});
      },
    }} };
}
