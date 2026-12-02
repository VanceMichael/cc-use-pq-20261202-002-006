import type {View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {member,role} from '../core/access.js';
import {DeskError,fail,range} from '../core/input.js';
import type {Instant} from '../core/input.js';
import {agreementParties,assertTerms} from '../commission/agreement.js';
import type {AgreementVersion} from '../commission/agreement.js';
import {artworkFresh} from '../commission/artwork.js';
import {authorities,availableForRelease} from '../plant/lots.js';
import type {Lot} from '../plant/lots.js';
import {clearanceSummary} from '../plant/clearance.js';
import {lotDeviations} from '../plant/deviations.js';
import {dispatchView,lotDistribution,stock} from './dispatch.js';
import type {Dispatch} from './dispatch.js';
import {activeHolds} from './holds.js';
import {recallsFor} from './recallScope.js';
import {chainCustodians,legsVisibleTo} from './chain.js';
import type {Forwarding,LegReturn} from './forwarding.js';

function qualification(view:View,lot:Lot,at:Instant) {
  try {
    availableForRelease(view,lot,at);
    return null;
  } catch(error) {
    if(error instanceof DeskError) {
      return {code:error.code,message:error.message};
    }
    throw error;
  }
}

export function publicLot(view:View,lotId:string) {
  const lot=view.find<Lot>('lot',lotId);
  if(!lot?.release) {
    fail('not_found','没有可查询的放行批次',404);
  }
  const {artwork,contract}=authorities(view,lot);
  const recalled=recallsFor(view,lot).length>0;
  return {
    lot:lot.id,product:contract.terms.product,producedAt:lot.producedAt,
    releasedAt:lot.release.at,label:artwork.panel,advice:recalled?'停止销售并联系委托方':'可查询',
  };
}

export function caseDesk(view:View,actor:Actor,at:Instant) {
  role(actor,'brand','plant','lab','warehouse');
  if(actor.role==='warehouse') {
    const dispatches=view.all<Dispatch>('dispatch').filter(row=>row.destination===actor.org);
    const received=dispatches.map(row=>dispatchView(view,actor,row.id));
    const pending=received.filter(row=>row.state!=='cancelled' &&
      (row.state==='in-transit'||row.disposition.some(line=>line.stopSale)));
    const ownStock=view.all<Lot>('lot').filter(row=>row.plant===actor.org&&row.disposition==='released')
      .map(lot=>{
        const reason=qualification(view,lot,at);
        const inventory=stock(view,lot);
        return {lot:lot.id,revision:lot.revision,inventory:{...inventory,shippable:reason?0:inventory.shippable},reason};
      });
    // 配送中心视角：待签收/待处理的转发段，以及本中心实际掌握的批次库存。
    const outgoing=view.all<Forwarding>('forwarding').filter(row=>row.center===actor.org);
    const incoming=view.all<Forwarding>('forwarding').filter(row=>row.destination===actor.org);
    const centerLots=[...new Set(view.all<Dispatch>('dispatch')
      .filter(row=>row.destination===actor.org&&row.state==='signed')
      .flatMap(row=>row.lines.map(line=>line.lot)))]
      .map(lotId=>{
        const lot=view.require<Lot>('lot',lotId);
        const chain=lotDistribution(view,lotId);
        const onHand=chain.centerStock.find(row=>row.center===actor.org)?.onHand??0;
        return {lot:lotId,revision:lot.revision,onHand,
          stopSale:recallsFor(view,lot).length>0,pendingShorts:chain.pendingShorts
            .filter(row=>row.custodian===actor.org)};
      })
      .filter(row=>row.onHand>0||row.pendingShorts.length>0);
    return {pendingReceipts:pending,ownStock,
      forwarding:{outgoing,incoming,inventory:centerLots}};
  }
  const side=actor.role==='brand'?'brand':'plant';
  return view.all<Lot>('lot').filter(lot=>lot[side]===actor.org&&lot.disposition==='open')
    .map(lot=>{
      const result=clearanceSummary(view,lot);
      const reason=qualification(view,lot,at);
      const deviations=lotDeviations(view,lot.id);
      const next=reason?'resolve-authorization':deviations.some(row=>row.state!=='corrected')?'resolve-deviation':
        result.lastResult==='failed'?'investigate-test':
        result.lastResult==='pending'?'submit-inspection':!result.packaging.length?'check-packaging':'brand-review';
      return {lot:lot.id,revision:lot.revision,producedAt:lot.producedAt,next,reason};
    }).sort((a,b)=>a.producedAt.localeCompare(b.producedAt)||a.lot.localeCompare(b.lot));
}

/**
 * 按原厂批次查看各运输段保管事实。品牌方/工厂看全链；
 * 门店和中心只能看到自己作为发货方或接收方的运输段，看不到其他门店的收货记录。
 */
export function chainLot(view:View,actor:Actor,lotId:string) {
  role(actor,'brand','plant','warehouse');
  const lot=view.require<Lot>('lot',lotId);
  if(actor.role==='warehouse') {
    if(!chainCustodians(view,lotId).includes(actor.org)) {
      fail('not_found','记录不存在',404);
    }
    const visible=new Set(legsVisibleTo(view,lotId,actor.org).map(leg=>leg.leg));
    const full=lotDistribution(view,lotId);
    return {
      lot:lotId,
      legs:full.legs.filter(leg=>visible.has(leg.leg)),
      custodians:full.custodians.filter(bucket=>bucket.org===actor.org),
      centerStock:full.centerStock.filter(row=>row.center===actor.org),
      pendingShorts:full.pendingShorts.filter(row=>row.custodian===actor.org),
    };
  }
  member(actor,...agreementParties(lot));
  return lotDistribution(view,lotId);
}

export function traceLot(view:View,actor:Actor,lotId:string,at:Instant) {
  role(actor,'brand','plant','lab','warehouse');
  const lot=view.require<Lot>('lot',lotId);
  member(actor,...agreementParties(lot));
  const {contract,artwork}=authorities(view,lot);
  const reason=qualification(view,lot,at);
  const inventory=stock(view,lot);
  return {
    lot,
    release:clearanceSummary(view,lot),
    inventory:{...inventory,shippable:reason?0:inventory.shippable},
    releaseBlock:reason,
    currentLabelMatches:artworkFresh(view,artwork),
    contractedProduct:contract.terms.product,
    holds:activeHolds(view,lot.id),
    deviations:lotDeviations(view,lot.id),
    recalls:recallsFor(view,lot).map(({id,status})=>({id,status})),
  };
}

interface ActivityBucket {
  day: string;
  fabricated: number;
  released: number;
  rejected: number;
  dispatched: number;
  received: number;
  short: number;
  refused: number;
  forwarded: number;
  shopReceived: number;
  shopRefused: number;
  shopShort: number;
  returned: number;
}

function dayBucket(buckets:Map<string,ActivityBucket>,when:Instant) {
  const day=when.slice(0,10);
  let bucket=buckets.get(day);
  if(!bucket){
    bucket={day,fabricated:0,released:0,rejected:0,dispatched:0,received:0,short:0,refused:0,
      forwarded:0,shopReceived:0,shopRefused:0,shopShort:0,returned:0};
    buckets.set(day,bucket);
  }
  return bucket;
}

export function activity(view:View,actor:Actor,from:unknown,until:unknown) {
  role(actor,'brand','plant');
  const interval=range(from,until);
  const during=(at:Instant)=>interval.from<=at && at<interval.until;
  const buckets=new Map<string,ActivityBucket>();
  const side=actor.role==='brand'?'brand':'plant';
  for(const lot of view.all<Lot>('lot').filter(row=>row[side]===actor.org)){
    if(during(lot.producedAt)){
      dayBucket(buckets,lot.producedAt).fabricated+=lot.produced;
    }
    if(lot.release && during(lot.release.at)){
      dayBucket(buckets,lot.release.at).released+=lot.produced;
    }
    if(lot.rejection && during(lot.rejection.at)){
      dayBucket(buckets,lot.rejection.at).rejected+=lot.produced;
    }
  }
  for(const dispatch of view.all<Dispatch>('dispatch').filter(row=>row[side]===actor.org&&row.state!=='cancelled')){
    if(during(dispatch.sealedAt)){
      dayBucket(buckets,dispatch.sealedAt).dispatched+=dispatch.lines.reduce((n,l)=>n+l.qty,0);
    }
    if(dispatch.arrival && during(dispatch.arrival.signedAt)){
      const bucket=dayBucket(buckets,dispatch.arrival.signedAt);
      for(const line of dispatch.arrival.lines){
        bucket.received+=line.received;
        bucket.short+=line.short;
        bucket.refused+=line.refused;
      }
    }
  }
  // 转发段（中心→门店）单列统计，不与首段数量相加，避免追溯里把同一实物算两份。
  const brandLots=new Set(view.all<Lot>('lot').filter(row=>row[side]===actor.org).map(row=>row.id));
  for(const forwarding of view.all<Forwarding>('forwarding').filter(row=>row.state!=='cancelled')){
    const touches=forwarding.lines.some(line=>brandLots.has(line.lot));
    if(actor.role==='plant' && !touches){
      continue;
    }
    if(during(forwarding.sealedAt)){
      dayBucket(buckets,forwarding.sealedAt).forwarded+=
        forwarding.lines.reduce((n,l)=>n+l.qty,0);
    }
    if(forwarding.arrival && during(forwarding.arrival.signedAt)){
      const bucket=dayBucket(buckets,forwarding.arrival.signedAt);
      for(const line of forwarding.arrival.lines){
        bucket.shopReceived+=line.received;
        bucket.shopShort+=line.short;
        bucket.shopRefused+=line.refused;
      }
    }
  }
  for(const legReturn of view.all<LegReturn>('legReturn')){
    if(brandLots.has(legReturn.lot) && during(legReturn.returnedAt)){
      dayBucket(buckets,legReturn.returnedAt).returned+=legReturn.units;
    }
  }
  return {interval,clock:'UTC',buckets:[...buckets.values()].sort((a,b)=>a.day.localeCompare(b.day))};
}

export function agreementCapacity(view:View,actor:Actor,contractId:string,at:Instant) {
  const contract=view.require<AgreementVersion>('agreementVersion',contractId);
  member(actor,...agreementParties(contract));
  const lots=view.all<Lot>('lot').filter(row=>row.agreementVersion===contractId);
  const used=lots.reduce((sum,row)=>sum+row.produced,0);
  let active=true;
  try {
    assertTerms(view,contract,at);
  } catch(error){
    if(!(error instanceof DeskError)){
      throw error;
    }
    active=false;
  }
  return {
    version:contractId,ceiling:contract.terms.maxUnits,used,unused:contract.terms.maxUnits-used,
    qualifiedNow:active,byDisposition:Object.fromEntries((['open','released','rejected'] as const)
      .map(state=>[state,lots.filter(row=>row.disposition===state).reduce((n,row)=>n+row.produced,0)])),
  };
}
