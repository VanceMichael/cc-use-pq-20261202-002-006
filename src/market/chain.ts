import type {View} from '../core/store.js';
import {fail} from '../core/input.js';
import type {Lot} from '../plant/lots.js';
import type {Dispatch, RecoveryEntry} from './dispatch.js';
import type {Forwarding, LegReturn, ShortageCase} from './forwarding.js';

export type Custodian = string;

export interface ChainLine {
  lot: string;
  qty: number;
  received: number;
  refused: number;
  short: number;
  unsigned: number;
  /** 转发段拒收后已实际退回中心的数量。 */
  returned: number;
}

/**
 * 一条运输段（品牌/工厂→中心的首段，或中心→门店的转发段）上，
 * 每个批次按已确立保管事实拆分出的责任数量。
 */
export interface LegCustody {
  leg: string;
  kind: 'dispatch' | 'forwarding';
  shipper: Custodian;
  custodian: Custodian;
  destination: Custodian;
  active: boolean;
  lines: ChainLine[];
}

export interface CustodyBucket {
  org: Custodian;
  gross: number;
  recovered: number;
  losses: number;
  located: number;
  outstanding: number;
}

export interface LotChain {
  lot: string;
  legs: LegCustody[];
  /** 各保管人当前仍需对召回负责、尚未处置结案的数量。 */
  buckets: Map<Custodian, CustodyBucket>;
  /** 已登记、尚未核定结案的短缺待查段。 */
  pendingShorts: {leg: string; custodian: Custodian; units: number}[];
  /** 各配送中心实际掌握、可继续转发的数量。 */
  centerBalances: Map<Custodian, number>;
  /** 全部中心在库数量之和。 */
  centerOnHand: number;
}

function lineOf(qty: number, received: number, refused: number, short: number,
  unsigned: number, returned = 0, lot = ''): ChainLine {
  return {lot, qty, received, refused, short, unsigned, returned};
}

function dispatchCustody(item: Dispatch): LegCustody {
  const lines = item.lines.map(line => {
    const arrival = item.arrival?.lines.find(row => row.lot === line.lot);
    if (item.state === 'cancelled' || !arrival) {
      return lineOf(line.qty, 0, 0, 0, line.qty, 0, line.lot);
    }
    return lineOf(line.qty, arrival.received, arrival.refused, arrival.short, 0, 0, line.lot);
  });
  return {
    leg: item.id, kind: 'dispatch', shipper: item.plant, custodian: item.plant,
    destination: item.destination, active: item.state !== 'cancelled', lines,
  };
}

function forwardingCustody(item: Forwarding, returns: LegReturn[]): LegCustody {
  const lines = item.lines.map(line => {
    const arrival = item.arrival?.lines.find(row => row.lot === line.lot);
    if (item.state === 'cancelled' || !arrival) {
      return lineOf(line.qty, 0, 0, 0, line.qty, 0, line.lot);
    }
    const returned = returns
      .filter(row => row.forwarding === item.id && row.lot === line.lot)
      .reduce((sum, row) => sum + row.units, 0);
    return lineOf(line.qty, arrival.received, arrival.refused, arrival.short, 0, returned, line.lot);
  });
  return {
    leg: item.id, kind: 'forwarding', shipper: item.center, custodian: item.center,
    destination: item.destination, active: item.state !== 'cancelled', lines,
  };
}

/**
 * 按批次汇总自工厂放行后的全部运输段保管事实。同一实物在任意时刻只归一个保管人负责：
 * 在途段归发货方，签收量归接收方，拒收量在退回前仍归发货方，短缺量保留为待查责任。
 */
export function lotChain(view: View, lotId: string): LotChain {
  const legs: LegCustody[] = [];
  const returns = view.all<LegReturn>('legReturn');
  for (const item of view.all<Dispatch>('dispatch')) {
    if (item.lines.some(line => line.lot === lotId)) {
      legs.push(dispatchCustody(item));
    }
  }
  for (const item of view.all<Forwarding>('forwarding')) {
    if (item.lines.some(line => line.lot === lotId)) {
      legs.push(forwardingCustody(item, returns));
    }
  }
  legs.sort((a, b) => a.leg.localeCompare(b.leg));

  const gross = new Map<Custodian, number>();
  const addGross = (org: Custodian, units: number) => gross.set(org, (gross.get(org) ?? 0) + units);
  const pendingShorts: LotChain['pendingShorts'] = [];
  // 中心在库按实物流水独立累计，避免与责任桶重复计算。
  const centerBalances = new Map<Custodian, number>();
  const adjustCenter = (org: Custodian, delta: number) =>
    centerBalances.set(org, (centerBalances.get(org) ?? 0) + delta);

  // 责任量按净流量逐保管人累计，保证同一实物任一时刻只归一个保管人：
  // 接收方 +签收入库；发货方 -签收转出；在途、拒收（未退回）、短缺仍留在发货方账上。
  for (const leg of legs) {
    for (const line of leg.lines) {
      if (line.lot !== lotId || !leg.active) {
        continue;
      }
      if (leg.kind === 'dispatch') {
        // 工厂发货：未签收（在途/拒收/短缺）留工厂，签收转中心。
        addGross(leg.shipper, line.unsigned + line.refused + line.short);
        addGross(leg.destination, line.received);
        if (line.received > 0) {
          adjustCenter(leg.destination, line.received);
        }
        if (line.short > 0) {
          pendingShorts.push({leg: leg.leg, custodian: leg.shipper, units: line.short});
        }
      } else {
        // 中心转发：整行先从中心的上游签收责任净转出，再把仍留在中心的
        // 在途/拒收/短缺部分加回；签收量归门店。任一实物只在一个保管人账上。
        addGross(leg.custodian, -line.qty);
        addGross(leg.custodian, line.unsigned + line.refused + line.short);
        addGross(leg.destination, line.received);
        // 实物离开中心：整行先出库，退回/找回再入库。
        adjustCenter(leg.custodian, -line.qty);
        if (line.short > 0) {
          pendingShorts.push({leg: leg.leg, custodian: leg.custodian, units: line.short});
        }
      }
    }
  }
  // 拒收实物实际退回中心，在库恢复；短缺核定找回同理（责任仍在中心，待后续处置）。
  for (const row of returns.filter(item => item.lot === lotId)) {
    if (legs.some(leg => leg.leg === row.forwarding && leg.active)) {
      adjustCenter(row.center, row.units);
    }
  }
  for (const item of view.all<ShortageCase>('shortageCase')
    .filter(row => row.lot === lotId && row.conclusion === 'located')) {
    adjustCenter(item.custodian, item.units);
  }
  const centerOnHand = [...centerBalances.values()].reduce((sum, value) => sum + Math.max(0, value), 0);

  // 工厂尚未首段发出的在库量也是召回责任的一部分，补入工厂保管桶。
  const lot = view.all<Lot>('lot').find(item => item.id === lotId);
  if (lot) {
    const shipped = view.all<Dispatch>('dispatch')
      .filter(item => item.state !== 'cancelled')
      .reduce((sum, item) => sum + (item.lines.find(line => line.lot === lotId)?.qty ?? 0), 0);
    const plantOnHand = lot.produced - shipped;
    if (plantOnHand > 0) {
      addGross(lot.plant, plantOnHand);
    }
  }

  const recoveries = view.all<RecoveryEntry>('recovery').filter(item => item.lot === lotId);
  const shortageCases = view.all<ShortageCase>('shortageCase').filter(item => item.lot === lotId);
  const buckets = new Map<Custodian, CustodyBucket>();
  for (const [org, total] of gross) {
    const recovered = recoveries
      .filter(item => recoveryCustodian(view, item) === org)
      .reduce((sum, item) => sum + item.units, 0);
    const ownCases = shortageCases.filter(item => item.custodian === org);
    const losses = ownCases.filter(item => item.conclusion === 'loss')
      .reduce((sum, item) => sum + item.units, 0);
    const located = ownCases.filter(item => item.conclusion === 'located')
      .reduce((sum, item) => sum + item.units, 0);
    // 核定短缺（loss）从责任量中核销；找回（located）仍由该保管人掌握，需另行处置。
    buckets.set(org, {org, gross: total, recovered, losses, located, outstanding: total - recovered - losses});
  }
  return {lot: lotId, legs, buckets, pendingShorts, centerBalances, centerOnHand};
}

/** 处置凭据所对应的实际保管人。 */
export function recoveryCustodian(view: View, entry: RecoveryEntry): Custodian {
  if (entry.forwarding) {
    const forwarding = view.require<Forwarding>('forwarding', entry.forwarding);
    return entry.location === 'destination' ? forwarding.destination : forwarding.center;
  }
  if (!entry.dispatch) {
    fail('invalid_leg', '处置凭据缺少运输段');
  }
  const dispatch = view.require<Dispatch>('dispatch', entry.dispatch);
  return entry.location === 'destination' ? dispatch.destination : dispatch.plant;
}

export function chainCustodians(view: View, lotId: string): Custodian[] {
  const orgs = new Set<Custodian>();
  for (const leg of lotChain(view, lotId).legs) {
    orgs.add(leg.shipper).add(leg.destination);
  }
  return [...orgs].sort();
}

/** 门店只看得到自己作为发货方或接收方的运输段，看不到其他门店的收货记录。 */
export function legsVisibleTo(view: View, lotId: string, org: Custodian): LegCustody[] {
  return lotChain(view, lotId).legs.filter(leg => leg.shipper === org || leg.destination === org);
}
