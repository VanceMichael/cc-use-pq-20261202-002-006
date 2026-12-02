import type {Entity, Unit, View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {member, owns, role} from '../core/access.js';
import {boundedTime, choice, fail, id, instant, integer, list, object, text, unique, version} from '../core/input.js';
import type {Instant,Json} from '../core/input.js';
import {agreementParties} from '../commission/agreement.js';
import {availableForRelease} from '../plant/lots.js';
import type {Lot} from '../plant/lots.js';
import type {Receiver} from './receivers.js';
import {recallsFor} from './recallScope.js';
import {holdUnits} from './holds.js';
import {lotChain, recoveryCustodian} from './chain.js';
import type {Forwarding, LegReturn, ShortageCase} from './forwarding.js';

export interface LoadLine {
  lot: string;
  qty: number;
}

interface ReceiptLine {
  lot: string;
  received: number;
  short: number;
  refused: number;
}

export interface Dispatch extends Entity {
  brand: string;
  plant: string;
  receiver: string;
  destination: string;
  destinationCode: string;
  sealedAt: Instant;
  docket: string;
  lines: LoadLine[];
  state: 'in-transit' | 'signed' | 'cancelled';
  arrival?: {
    signedAt: Instant;
    signedBy: string;
    code: string;
    lines: ReceiptLine[];
  };
  cancellation?: {at: Instant; reason: string};
}

export interface RecoveryEntry extends Entity {
  /** 首段处置凭据必填；转发段处置留空并改填 forwarding。 */
  dispatch?: string;
  /** 转发段（中心→门店）处置凭据。 */
  forwarding?: string;
  lot: string;
  units: number;
  location: 'plant' | 'center' | 'destination';
  action: 'secured' | 'destroyed';
  occurredAt: Instant;
  reference: string;
  reportedBy: string;
}

export function shippingParties(item: Dispatch): string[] {
  return [item.brand, item.plant, item.destination];
}

function arrivedQuantity(line: LoadLine, dispatch: Dispatch): number {
  if (dispatch.state === 'cancelled') {
    return 0;
  }
  return dispatch.arrival?.lines.find(item => item.lot === line.lot)?.received ?? line.qty;
}

export function exposure(view: View, lotId: string) {
  return view.all<Dispatch>('dispatch').flatMap(dispatch => {
    const line = dispatch.lines.find(item => item.lot === lotId);
    return line && dispatch.state !== 'cancelled' ? [{
      dispatch: dispatch.id,
      destination: dispatch.destination,
      capacity: arrivedQuantity(line, dispatch),
      sent: line.qty,
      received: dispatch.arrival?.lines.find(item => item.lot === lotId)?.received ?? null,
      unresolved: dispatch.arrival?.lines.find(item => item.lot === lotId)?.short ?? line.qty,
    }] : [];
  });
}

export function recoveryFor(view: View, dispatch: string, lot: string) {
  return view.all<RecoveryEntry>('recovery').filter(item => item.dispatch === dispatch && item.lot === lot);
}

/** 首段在工厂侧核定找回的短缺，实物回到工厂可再分拨。 */
function locatedAtPlant(view: View, lotId: string): number {
  return view.all<ShortageCase>('shortageCase')
    .filter(item => item.lot === lotId && item.conclusion === 'located')
    .filter(item => {
      const leg = view.all<Dispatch>('dispatch').find(row => row.id === item.leg);
      return Boolean(leg && leg.plant === item.custodian);
    })
    .reduce((sum, item) => sum + item.units, 0);
}

export function stock(view: View, lot: Lot) {
  const rows = exposure(view, lot.id);
  const allocated = rows.reduce((sum, row) => sum + row.sent, 0);
  const returned = view.all<RecoveryEntry>('recovery').filter(row => row.lot === lot.id &&
    row.location === 'plant' && row.action === 'secured').reduce((sum, row) => sum + row.units, 0);
  const located = locatedAtPlant(view, lot.id);
  const held = holdUnits(view, lot.id);
  const affected = recallsFor(view, lot).length > 0;
  const unassigned = lot.produced - allocated - held + located;
  return {produced: lot.produced, allocated, held, returnedInIsolation: returned, locatedReturns: located,
    unassigned, affected, shippable: lot.disposition === 'released' && !affected ? unassigned : 0};
}

/** 按原厂批次汇总各运输段的保管事实，供品牌方与各保管人按权限回查。 */
export function lotDistribution(view: View, lotId: string) {
  const chain = lotChain(view, lotId);
  const returns = view.all<LegReturn>('legReturn');
  const shortages = view.all<ShortageCase>('shortageCase').filter(item => item.lot === lotId);
  const legs = chain.legs.map(leg => ({
    leg: leg.leg, kind: leg.kind, shipper: leg.shipper, destination: leg.destination,
    active: leg.active,
    lines: leg.lines.filter(line => line.lot === lotId).map(line => ({
      ...line,
      returns: leg.kind === 'forwarding'
        ? returns.filter(row => row.forwarding === leg.leg && row.lot === lotId)
        : [],
      shortageCases: shortages.filter(row => row.leg === leg.leg),
    })),
  }));
  const custodians = [...chain.buckets.values()].map(bucket => ({
    org: bucket.org, gross: bucket.gross, recovered: bucket.recovered, losses: bucket.losses,
    located: bucket.located, outstanding: bucket.outstanding,
  }));
  const centerStock = [...chain.centerBalances.entries()]
    .map(([center, units]) => ({center, onHand: Math.max(0, units)}))
    .filter(row => row.onHand > 0);
  return {lot: lotId, legs, custodians, centerStock, pendingShorts: chain.pendingShorts};
}

/** 当前保管人尚未处置结案的总量，处置凭据不得让同一实物被算两次。 */
export function outstandingFor(view: View, lot: Lot, org: string): number {
  return lotChain(view, lot.id).buckets.get(org)?.outstanding ?? 0;
}

function sealLines(tx: Unit, body: Json, receiver: Receiver): LoadLine[] {
  return unique(list(body, 'lines', 80).map(value => {
    const row = object(value);
    const lot = tx.require<Lot>('lot', id(row, 'lot'));
    const qty = integer(row, 'qty', 1, lot.produced);
    owns(tx.actor, lot.plant, 'warehouse');
    tx.assertVersion(lot, version(row));
    if (lot.brand !== receiver.brand || lot.disposition !== 'released') {
      fail('dispatch_lot', '批次必须已放行且归本收货方对应的委托方');
    }
    availableForRelease(tx, lot, tx.at);
    if (qty > stock(tx, lot).shippable) {
      fail('stock_unavailable', '批次数量不足，或已有召回限制');
    }
    return {lot: lot.id, qty};
  }), row => row.lot);
}

export function dispatchStock(tx: Unit, body: Json): Dispatch {
  role(tx.actor, 'warehouse');
  const receiver = tx.require<Receiver>('receiver', id(body, 'receiver'));
  if (receiver.suspended || tx.actor.org === receiver.destination) {
    fail('receiver_inactive', '该接收方当前不接受新出货');
  }
  const docket = id(body, 'docket');
  if (tx.all<Dispatch>('dispatch').some(row => row.plant === tx.actor.org && row.docket === docket)) {
    fail('dispatch_docket_used', '发货单编号已使用');
  }
  const item = tx.insert<Dispatch>('dispatch', {
    id: id(body, 'dispatch'), revision: 1, brand: receiver.brand, plant: tx.actor.org,
    receiver: receiver.id, destination: receiver.destination, destinationCode: receiver.code,
    state: 'in-transit', docket, lines: sealLines(tx, body, receiver), sealedAt: tx.at,
  });
  for (const line of item.lines) {
    tx.change('lot', tx.require<Lot>('lot', line.lot), {});
    tx.audit({kind: 'distribution.dispatched', subject: line.lot, orgs: agreementParties(item),
      detail: {dispatch: item.id, docket, qty: line.qty}});
  }
  return item;
}

export function signDispatch(tx: Unit, body: Json): Dispatch {
  const item = tx.require<Dispatch>('dispatch', id(body, 'dispatch'));
  owns(tx.actor, item.destination, 'warehouse');
  tx.assertVersion(item, version(body));
  if (item.state !== 'in-transit') {
    fail('dispatch_state', '当前发货单不可签收');
  }
  const signedAt = instant(body.signedAt);
  boundedTime(signedAt, item.sealedAt, tx.at);
  const code = id(body, 'code');
  if (tx.all<Dispatch>('dispatch').some(row => row.destination === tx.actor.org && row.arrival?.code === code)) {
    fail('receipt_exists', '接收回执编号已使用');
  }
  const lines = unique(list(body, 'lines', 80).map(value => {
    const row = object(value);
    const lot = id(row, 'lot');
    const sent = item.lines.find(line => line.lot === lot);
    if (!sent) {
      fail('unknown_line', '签收行找不到对应的发货行', 422);
    }
    const received = integer(row, 'received', 0, sent.qty);
    const refused = integer(row, 'refused', 0, sent.qty);
    if (received + refused > sent.qty) {
      fail('receipt_quantity', '签收及拒收数量超过出货数', 422);
    }
    return {lot, received, refused, short: sent.qty - received - refused};
  }), row => row.lot);
  if (lines.length !== item.lines.length) {
    fail('incomplete_receipt', '签收单须逐行给出已收、拒收或未收到数量', 422);
  }
  if (lines.some(line => {
    const prior = recoveryFor(tx, item.id, line.lot);
    const atDestination = prior.filter(p => p.location === 'destination').reduce((sum, p) => sum + p.units, 0);
    const atPlant = prior.filter(p => p.location === 'plant').reduce((sum, p) => sum + p.units, 0);
    const sent = item.lines.find(item => item.lot === line.lot)!.qty;
    return line.received < atDestination || sent < line.received + atPlant;
  })) {
    fail('receipt_recovery_conflict', '签收数量和已登记的实物处置彼此冲突');
  }
  const arrival = {signedAt, signedBy: tx.actor.id, code, lines};
  const next = tx.change('dispatch', item, {state: 'signed', arrival});
  for (const line of lines) {
    tx.audit({kind: 'distribution.receipt-confirmed', subject: line.lot, orgs: agreementParties(item),
      detail: {dispatch: item.id, code, ...line}});
  }
  tx.audit({kind: 'distribution.signed', subject: item.id, orgs: shippingParties(item),
    detail: {code, signedAt, lines}});
  return next;
}

export function cancelDispatch(tx: Unit, body: Json): Dispatch {
  const current = tx.require<Dispatch>('dispatch', id(body, 'dispatch'));
  owns(tx.actor, current.plant, 'warehouse');
  tx.assertVersion(current, version(body));
  if (current.state !== 'in-transit' ||
      tx.all<RecoveryEntry>('recovery').some(entry => entry.dispatch === current.id)) {
    fail('dispatch_state', '已有实物签收或处置，不能撤销出货记录');
  }
  const cancellation = {at: tx.at, reason: text(body, 'reason', 300)};
  const next = tx.change('dispatch', current, {state: 'cancelled', cancellation});
  for (const line of current.lines) {
    tx.change('lot', tx.require<Lot>('lot', line.lot), {});
    tx.audit({kind: 'distribution.allocation-reverted', subject: line.lot, orgs: agreementParties(current),
      detail: {dispatch: current.id, units: line.qty}});
  }
  tx.audit({kind: 'distribution.cancelled', subject: current.id, orgs: shippingParties(current), detail: cancellation});
  return next;
}

export function fileRecovery(tx: Unit, body: Json): RecoveryEntry {
  role(tx.actor, 'warehouse');
  const lotId = id(body, 'lot');
  const lot = tx.require<Lot>('lot', lotId);
  if (!recallsFor(tx, lot).some(r => r.status === 'active')) {
    fail('recovery_missing_scope', '只能对召回中的有效运输行登记处置');
  }
  const units = integer(body, 'units', 1, lot.produced);
  const action = choice(body, 'action', ['secured', 'destroyed']);
  const occurredAt = instant(body.occurredAt);
  const reference = id(body, 'reference');

  const forwardingId = body.forwarding === undefined ? undefined : id(body, 'forwarding');
  const dispatchId = body.dispatch === undefined ? undefined : id(body, 'dispatch');
  if ((forwardingId && dispatchId) || (!forwardingId && !dispatchId)) {
    fail('invalid_leg', '处置凭据须指明首段发货单或转发单中的一段', 422);
  }

  let entry: RecoveryEntry;
  if (forwardingId) {
    entry = fileForwardingRecovery(tx, body, forwardingId, lot, units, action, occurredAt, reference);
  } else {
    entry = fileDispatchRecovery(tx, body, dispatchId!, lot, units, action, occurredAt, reference);
  }
  return entry;
}

function assertReferenceUnused(tx: Unit, reference: string, org: string): void {
  const duplicate = tx.all<RecoveryEntry>('recovery').some(item => {
    if (item.reference !== reference) {
      return false;
    }
    return recoveryCustodian(tx, item) === org;
  });
  if (duplicate) {
    fail('recovery_reference', '该处置凭证已经登记');
  }
}

function fileDispatchRecovery(tx: Unit, body: Json, dispatchId: string, lot: Lot,
  units: number, action: RecoveryEntry['action'], occurredAt: Instant, reference: string): RecoveryEntry {
  const dispatch = tx.require<Dispatch>('dispatch', dispatchId);
  const location = choice(body, 'location', ['plant', 'destination']);
  member(tx.actor, dispatch[location]);
  tx.assertVersion(dispatch, version(body));
  const lotId = lot.id;
  const line = dispatch.lines.find(item => item.lot === lotId);
  if (!line || dispatch.state === 'cancelled') {
    fail('recovery_missing_scope', '只能对有效发货行登记处置');
  }
  const prior = recoveryFor(tx, dispatch.id, lotId);
  const arrival = dispatch.arrival?.lines.find(item => item.lot === lotId);
  if (location === 'destination' && !arrival) {
    fail('receipt_required', '接收方需先确认实际签收数量');
  }
  const recorded = prior.reduce((sum, row) => sum + row.units, 0);
  const locationCount = prior.filter(row => row.location === location).reduce((sum, row) => sum + row.units, 0);
  const locationLimit = arrival
    ? location === 'plant' ? line.qty - arrival.received : arrival.received
    : line.qty;
  if (recorded + units > line.qty || locationCount + units > locationLimit) {
    fail('recovery_quantity', '处置数超过该记录可核对的未处置数量');
  }
  // 同一保管人名下的责任总量只能被处置一次，跨段不得重复计算。
  const custodian = recoveryCustodian(tx, {dispatch: dispatch.id, location} as RecoveryEntry);
  const ownTotal = tx.all<RecoveryEntry>('recovery')
    .filter(item => item.lot === lotId && recoveryCustodian(tx, item) === custodian)
    .reduce((sum, item) => sum + item.units, 0);
  if (ownTotal + units > outstandingFor(tx, lot, custodian)) {
    fail('recovery_double_count', '处置数量超过该保管人仍负责的实物，不能重复计算');
  }
  boundedTime(occurredAt, dispatch.sealedAt, tx.at);
  assertReferenceUnused(tx, reference, tx.actor.org);
  const entry = tx.insert<RecoveryEntry>('recovery', {
    id: id(body, 'recovery'), revision: 1, dispatch: dispatch.id, lot: lotId, units, location, action,
    occurredAt, reference, reportedBy: tx.actor.id,
  });
  tx.change('dispatch', dispatch, {});
  tx.audit({kind: 'distribution.recovered', subject: lotId, orgs: agreementParties(lot),
    detail: {dispatch: dispatch.id, entry: entry.id, units, location, action}});
  return entry;
}

function fileForwardingRecovery(tx: Unit, body: Json, forwardingId: string, lot: Lot,
  units: number, action: RecoveryEntry['action'], occurredAt: Instant, reference: string): RecoveryEntry {
  const forwarding = tx.require<Forwarding>('forwarding', forwardingId);
  const location = choice(body, 'location', ['center', 'destination']);
  member(tx.actor, location === 'destination' ? forwarding.destination : forwarding.center);
  const lotId = lot.id;
  const line = forwarding.lines.find(item => item.lot === lotId);
  const arrival = forwarding.arrival?.lines.find(item => item.lot === lotId);
  if (!line || forwarding.state === 'cancelled' || !arrival) {
    fail('recovery_missing_scope', '只能对已签收的有效转发行登记处置');
  }
  tx.assertVersion(forwarding, version(body));
  const prior = tx.all<RecoveryEntry>('recovery')
    .filter(item => item.forwarding === forwardingId && item.lot === lotId);
  const lineTotal = prior.reduce((sum, item) => sum + item.units, 0);
  if (lineTotal + units > line.qty) {
    fail('recovery_quantity', '处置数超过该转发行可核对的未处置数量');
  }
  if (location === 'destination') {
    const atDestination = prior.filter(item => item.location === 'destination')
      .reduce((sum, item) => sum + item.units, 0);
    if (atDestination + units > arrival.received) {
      fail('recovery_quantity', '门店处置数不能超过本行实际签收数量');
    }
  } else {
    const returns = tx.all<LegReturn>('legReturn')
      .filter(item => item.forwarding === forwardingId && item.lot === lotId)
      .reduce((sum, item) => sum + item.units, 0);
    const atCenter = prior.filter(item => item.location === 'center')
      .reduce((sum, item) => sum + item.units, 0);
    // 中心可处置：拒收已退回 + 短缺经核定找回；在途未签收部分不可提前处置。
    const centerLineLimit = returns + arrival.short;
    if (atCenter + units > centerLineLimit) {
      fail('recovery_quantity', '中心只能处置已实际退回或核定找回的数量');
    }
  }
  const custodian = recoveryCustodian(tx, {forwarding: forwarding.id, location} as RecoveryEntry);
  const ownTotal = tx.all<RecoveryEntry>('recovery')
    .filter(item => item.lot === lotId && recoveryCustodian(tx, item) === custodian)
    .reduce((sum, item) => sum + item.units, 0);
  if (ownTotal + units > outstandingFor(tx, lot, custodian)) {
    fail('recovery_double_count', '处置数量超过该保管人仍负责的实物，不能重复计算');
  }
  boundedTime(occurredAt, forwarding.sealedAt, tx.at);
  assertReferenceUnused(tx, reference, tx.actor.org);
  const entry = tx.insert<RecoveryEntry>('recovery', {
    id: id(body, 'recovery'), revision: 1, forwarding: forwarding.id, lot: lotId, units, location,
    action, occurredAt, reference, reportedBy: tx.actor.id,
  });
  tx.change('forwarding', forwarding, {});
  tx.audit({kind: 'forwarding.recovered', subject: lotId,
    orgs: Array.from(new Set([lot.brand, lot.plant, forwarding.center, forwarding.destination])),
    detail: {forwarding: forwarding.id, entry: entry.id, units, location, action}});
  return entry;
}

export function dispatchView(view: View, actor: Actor, dispatchId: string) {
  const item = view.require<Dispatch>('dispatch', dispatchId);
  member(actor, ...shippingParties(item));
  return {
    ...item,
    disposition: item.lines.map(line => {
      const lot = view.require<Lot>('lot', line.lot);
      return {
        lot: line.lot,
        stopSale: recallsFor(view, lot).length > 0,
        recovered: recoveryFor(view, item.id, line.lot),
      };
    }),
  };
}
