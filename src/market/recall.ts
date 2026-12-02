import type {Entity,Unit,View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {member,owns,role} from '../core/access.js';
import {fail,id,integer,text,version} from '../core/input.js';
import type {Instant,Json} from '../core/input.js';
import {agreementParties} from '../commission/agreement.js';
import type {Lot} from '../plant/lots.js';
import {stock} from './dispatch.js';
import {lotChain,chainCustodians} from './chain.js';
import {inScope,readScope} from './recallScope.js';
import type {Recall} from './recallScope.js';

interface Containment extends Entity {
  recall: string;
  lot: string;
  plant: string;
  confirmedAt: Instant;
  units: number;
  manifest: string;
  operator: string;
}

/** 配送中心对召回时仍在库、尚未发出实物的现场清点隔离。 */
interface CenterContainment extends Entity {
  recall: string;
  lot: string;
  center: string;
  confirmedAt: Instant;
  units: number;
  manifest: string;
  operator: string;
}

function affected(view: View, recall: Recall) {
  return view.all<Lot>('lot').filter(lot => inScope(recall,lot));
}

export function raiseRecall(tx: Unit, body: Json): Recall {
  role(tx.actor,'brand');
  const draft: Recall = {
    id: id(body,'recall'), revision: 1, brand: tx.actor.org, scope: readScope(body.scope),
    reason: text(body,'reason',300), raisedAt: tx.at, raisedBy: tx.actor.id, status:'active',
  };
  const rows = affected(tx,draft);
  if (!rows.length) {
    fail('empty_recall','选择的范围内没有本企业批次',422);
  }
  const item=tx.insert<Recall>('recall',draft);
  tx.audit({kind:'recall.raised',subject:item.id,orgs:[item.brand,...rows.map(lot=>lot.plant)],
    detail:{scope:item.scope,initialLotIds:rows.map(lot=>lot.id)}});
  return item;
}

function factoryUnits(view: View, lot: Lot) {
  const balances=stock(view,lot);
  return balances.produced-balances.allocated;
}

export function confirmContainment(tx: Unit, body: Json): Containment {
  const recall=tx.require<Recall>('recall',id(body,'recall'));
  const lot=tx.require<Lot>('lot',id(body,'lot'));
  owns(tx.actor,lot.plant,'warehouse');
  tx.assertVersion(lot,version(body));
  if (recall.status!=='active'||!inScope(recall,lot)) {
    fail('not_in_recall','批次不在当前召回范围');
  }
  const units=integer(body,'units',0,lot.produced);
  if (units!==factoryUnits(tx,lot)) {
    fail('containment_quantity','现场清点必须核对未发出的全部批次数量');
  }
  const proof=tx.insert<Containment>('containment',{
    id:id(body,'containment'),revision:1,recall:recall.id,lot:lot.id,plant:lot.plant,
    confirmedAt:tx.at,units,manifest:id(body,'manifest'),operator:tx.actor.id,
  });
  tx.change('lot',lot,{});
  tx.audit({kind:'recall.containment-confirmed',subject:recall.id,orgs:agreementParties(lot),
    detail:{lot:lot.id,evidence:proof.id,units}});
  return proof;
}

/**
 * 召回在下段已发出、签收未回时到达：中心对自己仍掌握、尚未发出的在库份额清点隔离。
 * 数量必须等于该中心当前在库量，停发后续份额并以这一份凭据结案。
 */
export function confirmCenterContainment(tx: Unit, body: Json): CenterContainment {
  const recall=tx.require<Recall>('recall',id(body,'recall'));
  const lot=tx.require<Lot>('lot',id(body,'lot'));
  role(tx.actor,'warehouse');
  const center=id(body,'center');
  member(tx.actor,center);
  if (recall.status!=='active'||!inScope(recall,lot)||lot.brand!==recall.brand) {
    fail('not_in_recall','批次不在当前召回范围');
  }
  const onHand=Math.max(0,lotChain(tx,lot.id).centerBalances.get(center)??0);
  const units=integer(body,'units',0,lot.produced);
  if (units!==onHand) {
    fail('containment_quantity','中心清点必须核对本中心当前在库的全部数量');
  }
  const manifest=id(body,'manifest');
  if (tx.all<CenterContainment>('centerContainment')
    .some(item=>item.recall===recall.id&&item.lot===lot.id&&item.center===center)) {
    fail('containment_exists','该中心本批次的隔离清点已登记');
  }
  const proof=tx.insert<CenterContainment>('centerContainment',{
    id:id(body,'containment'),revision:1,recall:recall.id,lot:lot.id,center,
    confirmedAt:tx.at,units,manifest,operator:tx.actor.id,
  });
  tx.audit({kind:'recall.center-containment-confirmed',subject:recall.id,
    orgs:[lot.brand,lot.plant,center],detail:{lot:lot.id,center,evidence:proof.id,units}});
  return proof;
}

function lotProgress(view:View,recall:Recall,lot:Lot,visibleTo?:string) {
  const expected=factoryUnits(view,lot);
  const containment=view.all<Containment>('containment')
    .filter(row=>row.recall===recall.id&&row.lot===lot.id)
    .filter(row=>row.units===expected);
  const centerContainment=view.all<CenterContainment>('centerContainment')
    .filter(row=>row.recall===recall.id&&row.lot===lot.id);
  const containedCenters=new Map(centerContainment.map(row=>[row.center,row.units]));
  const chain=lotChain(view,lot.id);
  // 每个保管人一段：待处置数量必须清零（处置凭据、隔离清点或核定短缺核销）。
  const custodians=[...chain.buckets.values()]
    .filter(bucket=>!visibleTo||bucket.org===visibleTo)
    .map(bucket=>{
    let contained=0;
    if(bucket.org===lot.plant) {
      // 工厂现场清点覆盖工厂未发出在库桶。
      contained=containment.length?Math.min(bucket.gross,expected):0;
    } else {
      // 中心隔离清点只能覆盖该中心当前在库（未发出）的部分。
      const onHand=Math.max(0,chain.centerBalances.get(bucket.org)??0);
      contained=Math.min(containedCenters.get(bucket.org)??0,onHand);
    }
    return {
      org:bucket.org,gross:bucket.gross,recovered:bucket.recovered,
      losses:bucket.losses,located:bucket.located,contained,
      outstanding:Math.max(0,bucket.outstanding-contained),
    };
  });
  const legs=chain.legs
    .filter(leg=>!visibleTo||leg.shipper===visibleTo||leg.destination===visibleTo)
    .map(leg=>({
    leg:leg.leg,kind:leg.kind,shipper:leg.shipper,destination:leg.destination,active:leg.active,
    lines:leg.lines.filter(line=>line.lot===lot.id),
  }));
  const plantAccounted=containment.length>0;
  const custodyAccounted=custodians.every(bucket=>bucket.outstanding===0);
  return {
    lot:lot.id,plant:lot.plant,expectedAtPlant:expected,
    containment:visibleTo&&visibleTo!==lot.plant?[]:containment,
    centerContainment:visibleTo?centerContainment.filter(row=>row.center===visibleTo):centerContainment,
    custodians,legs,
    pendingShorts:chain.pendingShorts.filter(row=>!visibleTo||row.custodian===visibleTo),
    accountedFor:plantAccounted&&custodyAccounted,
  };
}

export function closeRecall(tx:Unit,body:Json):Recall {
  const item=tx.require<Recall>('recall',id(body,'recall'));
  owns(tx.actor,item.brand,'brand');
  tx.assertVersion(item,version(body));
  if(item.status!=='active'){
    fail('recall_closed','已经结案的召回不能重复结案');
  }
  const rows=affected(tx,item);
  const unresolved=rows.map(lot=>lotProgress(tx,item,lot)).filter(row=>!row.accountedFor);
  if(unresolved.length){
    fail('recall_open_items','仍有未确认的库存或发货行：'+unresolved.map(row=>row.lot).join('、'));
  }
  const closed={by:tx.actor.id,at:tx.at,document:id(body,'document')};
  const finalLotIds=rows.map(row=>row.id);
  const next=tx.change('recall',item,{status:'closed',finalLotIds,closed});
  tx.audit({kind:'recall.closed',subject:item.id,orgs:[item.brand,...rows.map(row=>row.plant)],
    detail:{...closed,lotIds:finalLotIds}});
  return next;
}

export function recallView(view:View,actor:Actor,recallId:string) {
  role(actor,'brand','warehouse','plant');
  const item=view.require<Recall>('recall',recallId);
  const rows=affected(view,item);
  if(actor.role==='brand') {
    member(actor,item.brand);
    return {recall:item,progress:rows.map(row=>lotProgress(view,item,row))};
  }
  // 工厂库房只看本厂批次；配送中心/门店看自己作为运输段保管人的批次。
  const local=rows.filter(row=>actor.role==='plant'
    ? row.plant===actor.org
    : chainCustodians(view,row.id).includes(actor.org));
  if(!local.length) {
    fail('not_found','记录不存在',404);
  }
  const {id,reason,raisedAt,status}=item;
  const visibleTo=actor.role==='plant'?undefined:actor.org;
  return {recall:{id,reason,raisedAt,status},
    progress:local.map(row=>lotProgress(view,item,row,visibleTo))};
}

export function recallQueue(view:View,actor:Actor) {
  role(actor,'brand','warehouse','plant');
  return view.all<Recall>('recall').flatMap(item=>{
    if(item.status!=='active') {
      return [];
    }
    const rows=affected(view,item).filter(row=>{
      if(actor.role==='brand') {
        return row.brand===actor.org;
      }
      if(actor.role==='plant') {
        return row.plant===actor.org;
      }
      return chainCustodians(view,row.id).includes(actor.org);
    });
    if(!rows.length) {
      return [];
    }
    const visibleTo=actor.role==='warehouse'?actor.org:undefined;
    const pending=rows.map(row=>lotProgress(view,item,row,visibleTo))
      .filter(row=>!row.accountedFor);
    return [{id:item.id,raisedAt:item.raisedAt,reason:item.reason,lots:rows.length,unresolved:pending.length}];
  }).sort((a,b)=>a.raisedAt.localeCompare(b.raisedAt)||a.id.localeCompare(b.id));
}
