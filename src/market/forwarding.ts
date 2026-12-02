import type {Entity, Unit, View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {member, owns, role} from '../core/access.js';
import {boundedTime, choice, fail, id, instant, integer, list, object, text, unique, version} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import type {Lot} from '../plant/lots.js';
import type {Receiver} from './receivers.js';
import {lotChain} from './chain.js';
import {recallsFor} from './recallScope.js';
import type {RecoveryEntry} from './dispatch.js';

export interface ForwardLine {
  lot: string;
  qty: number;
  /** 拒收改送时可指明来源退回凭据；普通转发留空。 */
  returnRef?: string;
}

interface ForwardReceiptLine {
  lot: string;
  received: number;
  short: number;
  refused: number;
}

export interface Forwarding extends Entity {
  brand: string;
  center: string;
  receiver: string;
  destination: string;
  destinationCode: string;
  /** 封车时锁定的送达地址；途中授权或地址变更不回改旧单。 */
  destinationAddress: string;
  docket: string;
  lines: ForwardLine[];
  sealedAt: Instant;
  state: 'in-transit' | 'signed' | 'cancelled';
  arrival?: {
    signedAt: Instant;
    signedBy: string;
    code: string;
    /** 实际收货地点，允许与封车地址不同，由签收门店据实登记。 */
    site: string;
    lines: ForwardReceiptLine[];
  };
  cancellation?: {at: Instant; reason: string};
  /** 撤单后接到旧单的门店补登的事实陈述，不产生保管转移。 */
  lateStatement?: {
    recordedAt: Instant;
    recordedBy: string;
    code: string;
    site: string;
    outcome: 'refused' | 'not-received';
    note: string;
  };
}

export interface LegReturn extends Entity {
  forwarding: string;
  lot: string;
  units: number;
  returnedAt: Instant;
  reference: string;
  confirmedBy: string;
  center: string;
}

export interface DeliveryRoute extends Entity {
  brand: string;
  center: string;
  /** 品牌方核定该中心可送的门店接收方编号（receiver.id）。 */
  allowed: string[];
  revisedAt: Instant;
  revisedBy: string;
}

export interface ShortageCase extends Entity {
  lot: string;
  leg: string;
  kind: 'dispatch' | 'forwarding';
  /** 该短缺段的责任保管人。 */
  custodian: string;
  units: number;
  openedAt: Instant;
  openedBy: string;
  reference: string;
  status: 'open' | 'resolved';
  conclusion?: 'loss' | 'located';
  resolution?: {at: Instant; by: string; document: string; note: string};
}

function routeParties(item: DeliveryRoute): string[] {
  return [item.brand, item.center];
}

export function forwardParties(item: Forwarding): string[] {
  return [item.brand, item.center, item.destination];
}

function requireRoute(tx: Unit, body: Json): DeliveryRoute {
  const center = id(body, 'center');
  const route = tx.all<DeliveryRoute>('deliveryRoute').find(item => item.center === center);
  if (!route) {
    fail('route_missing', '该配送中心尚未取得品牌方的送店授权', 422);
  }
  return route;
}

export function authorizeRoute(tx: Unit, body: Json): DeliveryRoute {
  role(tx.actor, 'brand');
  const center = id(body, 'center');
  if (tx.all<DeliveryRoute>('deliveryRoute').some(item => item.center === center)) {
    fail('route_exists', '该中心的送店授权已存在，请使用修订入口', 422);
  }
  const centerReceiver = tx.all<Receiver>('receiver')
    .find(item => item.destination === center && item.channel === 'distribution');
  if (!centerReceiver || centerReceiver.brand !== tx.actor.org) {
    fail('receiver_missing', '请先登记该配送中心接收方', 422);
  }
  const allowed = readAllowed(tx, body, tx.actor.org);
  const item = tx.insert<DeliveryRoute>('deliveryRoute', {
    id: id(body, 'route'), revision: 1, brand: tx.actor.org, center,
    allowed, revisedAt: tx.at, revisedBy: tx.actor.id,
  });
  tx.audit({kind: 'forwarding.route-authorized', subject: item.id, orgs: routeParties(item),
    detail: {center, allowed}});
  return item;
}

export function reviseRoute(tx: Unit, body: Json): DeliveryRoute {
  role(tx.actor, 'brand');
  const current = tx.require<DeliveryRoute>('deliveryRoute', id(body, 'route'));
  member(tx.actor, current.brand);
  tx.assertVersion(current, version(body));
  const allowed = readAllowed(tx, body, current.brand);
  const next = tx.change('deliveryRoute', current, {allowed, revisedAt: tx.at, revisedBy: tx.actor.id});
  tx.audit({kind: 'forwarding.route-revised', subject: next.id, orgs: routeParties(next),
    detail: {allowed, reason: text(body, 'reason', 300)}});
  return next;
}

function readAllowed(tx: Unit, body: Json, brand: string): string[] {
  const ids = unique(list(body, 'allowed', 200).map(value => id(object(value), 'receiver')),
    value => value);
  for (const receiverId of ids) {
    const target = tx.require<Receiver>('receiver', receiverId);
    if (target.brand !== brand || target.channel !== 'shop') {
      fail('route_target', '授权对象必须是本委托方名下的门店接收方', 422);
    }
  }
  return ids;
}

export function routeDirectory(view: View, actor: Actor) {
  role(actor, 'brand', 'warehouse');
  return view.all<DeliveryRoute>('deliveryRoute').filter(item =>
    actor.role === 'brand' ? item.brand === actor.org : item.center === actor.org)
    .map(item => {
      const allowed = item.allowed.map(receiverId => {
        const target = view.find<Receiver>('receiver', receiverId);
        return target ? {receiver: target.id, destination: target.destination,
          code: target.code, address: target.address, suspended: Boolean(target.suspended)}
          : {receiver: receiverId, destination: null, code: null, address: null, suspended: true};
      });
      return {...item, shops: allowed};
    });
}

function centerOnHand(view: View, lotId: string, center: string): number {
  return Math.max(0, lotChain(view, lotId).centerBalances.get(center) ?? 0);
}

export function forwardStock(tx: Unit, body: Json): Forwarding {
  role(tx.actor, 'warehouse');
  const route = requireRoute(tx, body);
  if (route.center !== tx.actor.org) {
    fail('forbidden', '只能从本配送中心转发', 403);
  }
  const receiver = tx.require<Receiver>('receiver', id(body, 'receiver'));
  if (!route.allowed.includes(receiver.id) || receiver.suspended ||
      receiver.brand !== route.brand || receiver.channel !== 'shop') {
    fail('route_unauthorized', '该门店不在本中心当前授权范围内或已暂停', 422);
  }
  if (receiver.destination === tx.actor.org) {
    fail('receiver_identity', '不能向本中心自己转发', 422);
  }
  const docket = id(body, 'docket');
  if (tx.all<Forwarding>('forwarding').some(row => row.center === tx.actor.org && row.docket === docket)) {
    fail('dispatch_docket_used', '转发单编号已使用', 422);
  }
  const requested = new Map<string, number>();
  const lines = unique(list(body, 'lines', 80).map(value => {
    const row = object(value);
    const lot = tx.require<Lot>('lot', id(row, 'lot'));
    const qty = integer(row, 'qty', 1, lot.produced);
    if (lot.brand !== route.brand || lot.disposition !== 'released') {
      fail('dispatch_lot', '批次必须已放行且归本授权对应的委托方');
    }
    if (recallsFor(tx, lot).some(item => item.status === 'active')) {
      fail('lot_recalled', '召回期间停止该批次的后续转发', 409);
    }
    const returnRef = row.returnRef === undefined ? undefined : id(row, 'returnRef');
    if (returnRef) {
      // returnRef 指向退回凭据编号（reference），不是台账实体编号。
      const legReturn = tx.all<LegReturn>('legReturn').find(item =>
        item.reference === returnRef && item.center === tx.actor.org);
      if (!legReturn || legReturn.lot !== lot.id || legReturn.units < qty) {
        fail('return_reference', '改送数量必须有对应的实物退回凭据', 422);
      }
    }
    // centerBalances 已扣除全部在途/已签收转发，并加回实物退回与核定找回量；
    // 同一请求内多行也要累计，避免一次请求超发。
    const queued = requested.get(lot.id) ?? 0;
    if (queued + qty > centerOnHand(tx, lot.id, tx.actor.org)) {
      fail('center_stock_unavailable', '中心未掌握足够的已签收实物，不能转发', 409);
    }
    requested.set(lot.id, queued + qty);
    return {lot: lot.id, qty, ...(returnRef ? {returnRef} : {})};
  }), row => row.lot);

  const item = tx.insert<Forwarding>('forwarding', {
    id: id(body, 'forwarding'), revision: 1, brand: route.brand, center: tx.actor.org,
    receiver: receiver.id, destination: receiver.destination, destinationCode: receiver.code,
    destinationAddress: receiver.address, docket, lines, sealedAt: tx.at, state: 'in-transit',
  });
  for (const line of item.lines) {
    tx.audit({kind: 'forwarding.dispatched', subject: line.lot, orgs: forwardParties(item),
      detail: {forwarding: item.id, docket, qty: line.qty, receiver: receiver.id,
        ...(line.returnRef ? {returnRef: line.returnRef} : {})}});
  }
  return item;
}

export function signForwarding(tx: Unit, body: Json): Forwarding {
  const item = tx.require<Forwarding>('forwarding', id(body, 'forwarding'));
  owns(tx.actor, item.destination, 'warehouse');
  if (item.state !== 'in-transit') {
    fail('dispatch_state', '当前转发单不可签收');
  }
  tx.assertVersion(item, version(body));
  const signedAt = instant(body.signedAt);
  boundedTime(signedAt, item.sealedAt, tx.at);
  const code = id(body, 'code');
  if (tx.all<Forwarding>('forwarding').some(row =>
    row.destination === tx.actor.org && row.arrival?.code === code)) {
    fail('receipt_exists', '接收回执编号已使用', 422);
  }
  const site = text(body, 'site', 240);
  const lines = unique(list(body, 'lines', 80).map(value => {
    const row = object(value);
    const lot = id(row, 'lot');
    const sent = item.lines.find(line => line.lot === lot);
    if (!sent) {
      fail('unknown_line', '签收行找不到对应的转发行', 422);
    }
    const received = integer(row, 'received', 0, sent.qty);
    const refused = integer(row, 'refused', 0, sent.qty);
    if (received + refused > sent.qty) {
      fail('receipt_quantity', '签收及拒收数量超过转发数', 422);
    }
    return {lot, received, refused, short: sent.qty - received - refused};
  }), row => row.lot);
  if (lines.length !== item.lines.length) {
    fail('incomplete_receipt', '签收单须逐行给出已收、拒收或未收到数量', 422);
  }
  if (lines.some(line => {
    const prior = tx.all<RecoveryEntry>('recovery')
      .filter(entry => entry.forwarding === item.id && entry.lot === line.lot);
    const atDestination = prior.filter(p => p.location === 'destination').reduce((sum, p) => sum + p.units, 0);
    return line.received < atDestination;
  })) {
    fail('receipt_recovery_conflict', '签收数量和已登记的实物处置彼此冲突');
  }
  const arrival = {signedAt, signedBy: tx.actor.id, code, site, lines};
  const next = tx.change('forwarding', item, {state: 'signed', arrival});
  for (const line of lines) {
    tx.audit({kind: 'forwarding.receipt-confirmed', subject: line.lot, orgs: forwardParties(item),
      detail: {forwarding: item.id, code, site, ...line}});
  }
  tx.audit({kind: 'forwarding.signed', subject: item.id, orgs: forwardParties(item),
    detail: {code, signedAt, site, lines}});
  return next;
}

export function cancelForwarding(tx: Unit, body: Json): Forwarding {
  const current = tx.require<Forwarding>('forwarding', id(body, 'forwarding'));
  owns(tx.actor, current.center, 'warehouse');
  tx.assertVersion(current, version(body));
  if (current.state !== 'in-transit' ||
      tx.all<LegReturn>('legReturn').some(entry => entry.forwarding === current.id) ||
      tx.all<RecoveryEntry>('recovery').some(entry => entry.forwarding === current.id)) {
    fail('dispatch_state', '已有实物签收、退回或处置，不能撤销转发记录');
  }
  const cancellation = {at: tx.at, reason: text(body, 'reason', 300)};
  const next = tx.change('forwarding', current, {state: 'cancelled', cancellation});
  for (const line of current.lines) {
    tx.audit({kind: 'forwarding.cancelled', subject: line.lot, orgs: forwardParties(current),
      detail: {forwarding: current.id, units: line.qty}});
  }
  return next;
}

/** 撤单后旧单才送达：门店据实登记拒收/未收到，不产生任何保管转移。 */
export function recordLateStatement(tx: Unit, body: Json): Forwarding {
  const current = tx.require<Forwarding>('forwarding', id(body, 'forwarding'));
  owns(tx.actor, current.destination, 'warehouse');
  tx.assertVersion(current, version(body));
  if (current.state !== 'cancelled') {
    fail('dispatch_state', '只有已撤回的转发单才能补登迟来事实');
  }
  if (current.lateStatement) {
    fail('statement_exists', '该撤回单的事实陈述已登记', 422);
  }
  const code = id(body, 'code');
  if (tx.all<Forwarding>('forwarding').some(row =>
    row.destination === tx.actor.org && (row.arrival?.code === code || row.lateStatement?.code === code))) {
    fail('receipt_exists', '回执编号已使用', 422);
  }
  const lateStatement = {
    recordedAt: tx.at, recordedBy: tx.actor.id, code, site: text(body, 'site', 240),
    outcome: choice(body, 'outcome', ['refused', 'not-received'] as const),
    note: text(body, 'note', 300),
  };
  const next = tx.change('forwarding', current, {lateStatement});
  tx.audit({kind: 'forwarding.late-statement', subject: current.id, orgs: forwardParties(current),
    detail: lateStatement});
  return next;
}

/** 部分拒收的实物实际退回中心，登记后中心才能重新安排去向。 */
export function confirmReturn(tx: Unit, body: Json): LegReturn {
  role(tx.actor, 'warehouse');
  const forwarding = tx.require<Forwarding>('forwarding', id(body, 'forwarding'));
  member(tx.actor, forwarding.center, forwarding.destination);
  if (forwarding.state !== 'signed') {
    fail('dispatch_state', '只有已签收的转发单才能登记拒收退回');
  }
  tx.assertVersion(forwarding, version(body));
  const lotId = id(body, 'lot');
  const line = forwarding.lines.find(item => item.lot === lotId);
  const arrival = forwarding.arrival?.lines.find(item => item.lot === lotId);
  if (!line || !arrival || arrival.refused <= 0) {
    fail('return_missing_scope', '该转发行没有可退回的拒收数量', 422);
  }
  const units = integer(body, 'units', 1, arrival.refused);
  const already = tx.all<LegReturn>('legReturn')
    .filter(item => item.forwarding === forwarding.id && item.lot === lotId)
    .reduce((sum, item) => sum + item.units, 0);
  if (already + units > arrival.refused) {
    fail('return_quantity', '退回数量超过该行的拒收数量', 422);
  }
  const reference = id(body, 'reference');
  if (tx.all<LegReturn>('legReturn').some(item => item.reference === reference &&
      item.center === forwarding.center)) {
    fail('recovery_reference', '该退回凭证已经登记', 422);
  }
  const returnedAt = instant(body.returnedAt);
  boundedTime(returnedAt, forwarding.arrival!.signedAt, tx.at);
  const entry = tx.insert<LegReturn>('legReturn', {
    id: id(body, 'legReturn'), revision: 1, forwarding: forwarding.id, lot: lotId, units,
    returnedAt, reference, confirmedBy: tx.actor.id, center: forwarding.center,
  });
  tx.change('forwarding', forwarding, {});
  tx.audit({kind: 'forwarding.returned', subject: lotId, orgs: forwardParties(forwarding),
    detail: {forwarding: forwarding.id, legReturn: entry.id, units, reference}});
  return entry;
}

export function resolveShortage(tx: Unit, body: Json): ShortageCase {
  role(tx.actor, 'brand');
  const lot = tx.require<Lot>('lot', id(body, 'lot'));
  member(tx.actor, lot.brand);
  const legId = id(body, 'leg');
  const chain = lotChain(tx, lot.id);
  const leg = chain.legs.find(item => item.leg === legId && item.active);
  if (!leg) {
    fail('not_found', '短缺对应的运输段不存在', 404);
  }
  const line = leg.lines.find(item => item.lot === lot.id);
  if (!line || line.short <= 0) {
    fail('shortage_missing_scope', '该运输段没有短缺待查数量', 422);
  }
  const units = integer(body, 'units', 1, lot.produced);
  const openCases = tx.all<ShortageCase>('shortageCase')
    .filter(item => item.lot === lot.id && item.leg === legId && item.status === 'open');
  const claimed = openCases.reduce((sum, item) => sum + item.units, 0);
  if (units > line.short || claimed + units > line.short) {
    fail('shortage_quantity', '待查登记数量超过该段短缺数量', 422);
  }
  const conclusion = choice(body, 'conclusion', ['loss', 'located'] as const);
  // 找回必须落在该段实际负责保管的机构，不能用下段到货抵消无关缺件。
  if (conclusion === 'located') {
    const keeper = id(body, 'keeper');
    if (keeper !== leg.custodian) {
      fail('shortage_keeper', '找回地点必须是该短缺段的责任保管人', 422);
    }
  }
  const reference = id(body, 'reference');
  if (tx.all<ShortageCase>('shortageCase').some(item => item.reference === reference)) {
    fail('recovery_reference', '该待查凭证已经登记', 422);
  }
  const resolution = {at: tx.at, by: tx.actor.id, document: id(body, 'document'),
    note: text(body, 'note', 300)};
  const item = tx.insert<ShortageCase>('shortageCase', {
    id: id(body, 'shortageCase'), revision: 1, lot: lot.id, leg: legId, kind: leg.kind,
    custodian: leg.custodian, units, openedAt: tx.at, openedBy: tx.actor.id, reference,
    status: 'resolved', conclusion, resolution,
  });
  tx.audit({kind: 'forwarding.shortage-resolved', subject: lot.id,
    orgs: Array.from(new Set([lot.brand, lot.plant, leg.custodian, leg.destination])),
    detail: {leg: legId, units, conclusion, reference}});
  return item;
}

export function forwardingView(view: View, actor: Actor, forwardingId: string) {
  const item = view.require<Forwarding>('forwarding', forwardingId);
  member(actor, ...forwardParties(item));
  return {
    ...item,
    disposition: item.lines.map(line => {
      const lot = view.require<Lot>('lot', line.lot);
      const returns = view.all<LegReturn>('legReturn')
        .filter(entry => entry.forwarding === item.id && entry.lot === line.lot);
      const recovered = view.all<RecoveryEntry>('recovery')
        .filter(entry => entry.forwarding === item.id && entry.lot === line.lot);
      return {lot: line.lot, stopSale: recallsFor(view, lot).length > 0, recovered, returns};
    }),
  };
}

