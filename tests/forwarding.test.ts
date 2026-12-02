import assert from 'node:assert/strict';
import test from 'node:test';
import {bench, centerNetwork, deliverToCenter, forwardBody, forwardReceiptBody,
  lotTrace, ready, release} from './harness.js';
import type {Bench} from './harness.js';
import type {Forwarding, LegReturn, ShortageCase} from '../src/market/forwarding.js';
import type {Recall} from '../src/market/recallScope.js';
import type {Lot} from '../src/plant/lots.js';

interface ChainView {
  lot: string;
  legs: {leg: string; kind: string; shipper: string; destination: string; active: boolean;
    lines: {lot: string; qty: number; received: number; refused: number; short: number;
      unsigned: number; returned: number; returns: unknown[]; shortageCases: unknown[]}[]}[];
  custodians: {org: string; gross: number; recovered: number; losses: number; located: number;
    outstanding: number}[];
  centerStock: {center: string; onHand: number}[];
  pendingShorts: {leg: string; custodian: string; units: number}[];
}

const chain = (h: Bench, lot = 'L1') => h.get<ChainView>('/desk/lot-chain/'+lot, 'brand');

test('中心只能转发自己确实签收且仍掌握的数量，门店只看得到本段', async t => {
  const h = await bench();
  t.after(h.dispose);
  const lot = await release(h, await ready(h));
  await centerNetwork(h);
  const {load} = await deliverToCenter(h, lot, 40);
  const balance = await chain(h);
  assert.deepEqual(balance.centerStock, [{center: 'hub', onHand: 40}]);

  // 未签收/不在库的数量不能转发。
  await h.rejected('center', 'forward-stock', forwardBody(lot, 41, 'RA', 'F1'),
    409, 'center_stock_unavailable');
  // 未获授权的门店不能送。
  await h.command('brand', 'revise-route', {
    route: 'RT1', version: 1, allowed: [{receiver: 'RB'}], reason: '暂停甲店配送',
  });
  await h.rejected('center', 'forward-stock', forwardBody(lot, 10, 'RA', 'F1'),
    422, 'route_unauthorized');
  await h.command('brand', 'revise-route', {
    route: 'RT1', version: 2, allowed: [{receiver: 'RA'}, {receiver: 'RB'}], reason: '恢复',
  });

  const first = await h.command<Forwarding>('center', 'forward-stock', forwardBody(lot, 30, 'RA', 'F1'));
  assert.equal(first.destinationAddress, '一号门店收货口');
  // 第二笔击穿剩余在库量（剩 10）。
  await h.rejected('center', 'forward-stock', forwardBody(lot, 15, 'RB', 'F2'),
    409, 'center_stock_unavailable');
  const second = await h.command<Forwarding>('center', 'forward-stock', forwardBody(lot, 10, 'RB', 'F2'));

  // 门店只核对自己这一段，看不到其他门店的收货记录。
  const shopAView = await h.get<ChainView>('/desk/lot-chain/L1', 'shopA');
  assert.deepEqual(shopAView.legs.map(leg => leg.destination), ['shop-a']);
  assert.ok(!shopAView.legs.some(leg => leg.destination === 'shop-b'));
  const shopBDesk = await h.get<{forwarding: {incoming: {id: string}[]}}>('/desk/work', 'shopB');
  assert.deepEqual(shopBDesk.forwarding.incoming.map(item => item.id), ['F2']);
  await h.rejected('shopB', 'sign-forwarding',
    {...forwardReceiptBody(h, first, lot, 1, 0)}, 404, 'not_found');

  // 门店签收自己这段（甲店实到 28、拒收 2）。
  const ackA = await h.command<Forwarding>('shopA', 'sign-forwarding',
    forwardReceiptBody(h, first, lot, 28, 2));
  assert.equal(ackA.arrival?.site, '一号门店收货口');
  await h.command<Forwarding>('shopB', 'sign-forwarding',
    forwardReceiptBody(h, second, lot, 10, 0, '二号门店收货口'));

  const after = await chain(h);
  assert.equal(after.custodians.find(bucket => bucket.org === 'shop-a')?.gross, 28);
  // 中心仍负责拒收 2 件（尚未实物退回），在库为 0。
  assert.equal(after.custodians.find(bucket => bucket.org === 'hub')?.gross, 2);
  assert.deepEqual(after.centerStock, []);
  // 首段追溯只算一次：工厂 allocated 仍是 40，转发不重复计产量。
  assert.equal((await lotTrace(h)).inventory.allocated, 40);
  assert.ok(load.id);
});

test('部分拒收实物退回中心后才能改送，未经确认的改送不能两方重复占有', async t => {
  const h = await bench();
  t.after(h.dispose);
  const lot = await release(h, await ready(h));
  await centerNetwork(h);
  await deliverToCenter(h, lot, 20);
  const first = await h.command<Forwarding>('center', 'forward-stock', forwardBody(lot, 20, 'RA', 'F1'));
  const ack = await h.command<Forwarding>('shopA', 'sign-forwarding',
    forwardReceiptBody(h, first, lot, 15, 5));

  // 退回前中心在库为 0，不能拿拒收量改送；凭空退回凭据先被拒，无凭据再被库存拦截。
  assert.deepEqual((await chain(h)).centerStock, []);
  await h.rejected('center', 'forward-stock',
    forwardBody(lot, 5, 'RB', 'F2', 'return-1'), 422, 'return_reference');
  await h.rejected('center', 'forward-stock', forwardBody(lot, 1, 'RB', 'F2'),
    409, 'center_stock_unavailable');

  // 门店登记实物退回中心。
  const legReturn = await h.command<LegReturn>('shopA', 'confirm-return', {
    forwarding: first.id, version: ack.revision, lot: lot.id, units: 5,
    returnedAt: h.at(), reference: 'return-1', legReturn: 'LR1',
  });
  assert.equal(legReturn.center, 'hub');
  assert.deepEqual((await chain(h)).centerStock, [{center: 'hub', onHand: 5}]);

  // 凭退回凭据改送到乙店；同一批货不会同时算在甲店和乙店。
  const redirect = await h.command<Forwarding>('center', 'forward-stock',
    forwardBody(lot, 5, 'RB', 'F2', 'return-1'));
  const redirectAck = await h.command<Forwarding>('shopB', 'sign-forwarding',
    forwardReceiptBody(h, redirect, lot, 5, 0, '二号门店收货口'));
  assert.equal(redirectAck.arrival?.lines[0]?.received, 5);
  const finalChain = await chain(h);
  assert.equal(finalChain.custodians.find(b => b.org === 'shop-a')?.gross, 15);
  assert.equal(finalChain.custodians.find(b => b.org === 'shop-b')?.gross, 5);
  assert.equal(finalChain.custodians.find(b => b.org === 'hub')?.gross ?? 0, 0);
});

test('短缺保留独立待查段，不能用下段到货抵消，品牌方可核定核销或找回', async t => {
  const h = await bench();
  t.after(h.dispose);
  const lot = await release(h, await ready(h));
  await centerNetwork(h);
  await deliverToCenter(h, lot, 30);
  const leg = await h.command<Forwarding>('center', 'forward-stock', forwardBody(lot, 12, 'RA', 'F1'));
  // 实到 10、拒收 0、短缺 2。
  await h.command<Forwarding>('shopA', 'sign-forwarding',
    forwardReceiptBody(h, leg, lot, 10, 0));
  const view = await chain(h);
  assert.deepEqual(view.pendingShorts, [{leg: 'F1', custodian: 'hub', units: 2}]);
  // 中心责任 = 在库 18 + 短缺 2 = 20；门店另有 10。
  assert.equal(view.custodians.find(bucket => bucket.org === 'hub')?.outstanding, 20);
  const f1Short = view.legs.find(leg => leg.leg === 'F1')?.lines[0];
  assert.equal(f1Short?.short, 2);

  // 找回必须落在责任保管人（中心），不能指到收货门店。
  await h.rejected('brand', 'resolve-shortage', {
    lot: lot.id, leg: 'F1', units: 2, conclusion: 'located', keeper: 'shop-a',
    reference: 'find-1', document: 'doc-1', note: '误指门店', shortageCase: 'SC1',
  }, 422, 'shortage_keeper');
  // 待查数量不能超登。
  await h.rejected('brand', 'resolve-shortage', {
    lot: lot.id, leg: 'F1', units: 3, conclusion: 'loss',
    reference: 'find-1', document: 'doc-1', note: '超量', shortageCase: 'SC1',
  }, 422, 'shortage_quantity');
  // 一件确认损失（核销责任），一件在中心找回（仍由中心掌握）。
  await h.command<ShortageCase>('brand', 'resolve-shortage', {
    lot: lot.id, leg: 'F1', units: 1, conclusion: 'loss',
    reference: 'loss-1', document: 'doc-1', note: '运输途中破损灭失', shortageCase: 'SC1',
  });
  await h.command<ShortageCase>('brand', 'resolve-shortage', {
    lot: lot.id, leg: 'F1', units: 1, conclusion: 'located', keeper: 'hub',
    reference: 'find-1', document: 'doc-2', note: '月台清点找回', shortageCase: 'SC2',
  });
  const resolved = await chain(h);
  const hubBucket = resolved.custodians.find(bucket => bucket.org === 'hub');
  assert.equal(hubBucket?.losses, 1);
  assert.equal(hubBucket?.located, 1);
  // 责任量 20 中 1 件核定损失核销，剩 19 件（18 在库 + 1 找回待处置）。
  assert.equal(hubBucket?.outstanding, 19);
  // 找回件回到中心在库（18 原有在库 + 1 找回 = 19），可再次安排去向。
  assert.deepEqual(resolved.centerStock, [{center: 'hub', onHand: 19}]);
});

test('途中变更授权或地址，接到旧单的门店仍能登记真实签收，撤单不冲销保管事实', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await ready(h);
  const lot = await release(h, seed);
  await centerNetwork(h);
  await deliverToCenter(h, lot, 10);
  const leg = await h.command<Forwarding>('center', 'forward-stock', forwardBody(lot, 10, 'RA', 'F1'));
  // 途中品牌方收窄授权；旧单仍按封车快照送达。
  await h.command('brand', 'revise-route', {
    route: 'RT1', version: 1, allowed: [{receiver: 'RB'}], reason: '甲店授权暂停',
  });
  const ack = await h.command<Forwarding>('shopA', 'sign-forwarding',
    forwardReceiptBody(h, leg, lot, 9, 1, '一号门店旧收货口'));
  assert.equal(ack.destinationAddress, '一号门店收货口');
  assert.equal(ack.arrival?.site, '一号门店旧收货口');

  // 另一批次的在途转发被中心撤回，旧单迟到时门店只能登记事实陈述、不能再签收占货。
  await h.command('brand', 'revise-route', {
    route: 'RT1', version: 2, allowed: [{receiver: 'RA'}, {receiver: 'RB'}], reason: '恢复甲店',
  });
  const lot2 = await release(h, seed, 'L2');
  await deliverToCenter(h, lot2, 8, 'DC2');
  const withdrawn = await h.command<Forwarding>('center', 'forward-stock',
    forwardBody(lot2, 8, 'RA', 'F3'));
  await h.command('center', 'cancel-forwarding', {
    forwarding: withdrawn.id, version: withdrawn.revision, reason: '门店临时闭店改派',
  });
  await h.rejected('shopA', 'sign-forwarding',
    forwardReceiptBody(h, withdrawn, lot2, 8, 0), 409, 'dispatch_state');
  const statement = await h.command<Forwarding>('shopA', 'record-late-statement', {
    forwarding: withdrawn.id, version: withdrawn.revision + 1, code: 'late-1',
    site: '一号门店旧收货口', outcome: 'not-received', note: '车辆到达时该单已撤回，货随车带走',
  });
  assert.equal(statement.lateStatement?.outcome, 'not-received');
  // 重复陈述不能覆盖已登记事实。
  await h.rejected('shopA', 'record-late-statement', {
    forwarding: withdrawn.id, version: withdrawn.revision + 2, code: 'late-2',
    site: '一号门店旧收货口', outcome: 'refused', note: '重复陈述',
  }, 422, 'statement_exists');
  // 撤回不改变保管事实：8 件仍在中心在库，可重新安排。
  assert.deepEqual((await chain(h, 'L2')).centerStock, [{center: 'hub', onHand: 8}]);
});

test('召回在转发在途时到达：停发后续份额，按最近保管人追货且处置只算一次', async t => {
  const h = await bench();
  t.after(h.dispose);
  const lot = await release(h, await ready(h));
  await centerNetwork(h);
  await deliverToCenter(h, lot, 40);
  const inbound = await h.command<Forwarding>('center', 'forward-stock', forwardBody(lot, 25, 'RA', 'F1'));
  // 召回在下段已发出、签收未回时到达。
  const recall = await h.command<Recall>('brand', 'raise-recall', {
    recall: 'C1', scope: {kind: 'lot', ref: lot.id}, reason: '门店配送途中发起召回',
  });
  // 后续尚未发出的份额被停掉（召回期间该批次不能再转发）。
  await h.rejected('center', 'forward-stock', forwardBody(lot, 5, 'RB', 'F2'),
    409, 'lot_recalled');

  // 从最近可证明的保管人追：在途段责任在中心；门店签收后量才转到门店。
  const pending = await h.get<{progress: {custodians: {org: string; outstanding: number}[]}[]}>(
    '/desk/recall/C1', 'brand');
  const before = Object.fromEntries(pending.progress[0]!.custodians.map(c => [c.org, c.outstanding]));
  assert.equal(before['hub'], 40);
  assert.equal(before['mill'], 20);

  const ack = await h.command<Forwarding>('shopA', 'sign-forwarding',
    forwardReceiptBody(h, inbound, lot, 25, 0));
  const afterSign = Object.fromEntries(
    (await h.get<{progress: {custodians: {org: string; outstanding: number}[]}[]}>(
      '/desk/recall/C1', 'brand')).progress[0]!.custodians.map(c => [c.org, c.outstanding]));
  assert.equal(afterSign['shop-a'], 25);
  assert.equal(afterSign['hub'], 15);

  // 门店登记本店实物处置（处置凭据有自己的版本，转发单另计版本）。
  await h.command('shopA', 'file-recovery', {
    recovery: 'R1', forwarding: inbound.id, lot: lot.id, version: ack.revision,
    location: 'destination', action: 'secured', units: 25,
    occurredAt: h.at(), reference: 'shop-proof',
  });
  const forwardingRevision = await h.get<{revision: number}>('/desk/forwarding/'+inbound.id, 'center');
  // 同一批货不能在中心再登记一次（门店已处置的 25 件）。
  await h.rejected('center', 'file-recovery', {
    recovery: 'R2', forwarding: inbound.id, lot: lot.id, version: forwardingRevision.revision,
    location: 'center', action: 'secured', units: 1,
    occurredAt: h.at(), reference: 'hub-double',
  }, 409, 'recovery_quantity');

  // 中心对仍在库、未发出的 15 件现场清点隔离。
  await h.command('center', 'confirm-center-containment', {
    recall: recall.id, lot: lot.id, center: 'hub', units: 15,
    containment: 'CC1', manifest: 'hub-count',
  });
  // 工厂未发出 20 件清点隔离。
  const lotState = (await lotTrace(h)).lot;
  await h.command('warehouse', 'confirm-containment', {
    recall: recall.id, lot: lot.id, version: lotState.revision,
    containment: 'P1', units: 20, manifest: 'plant-count',
  });
  // 全部实物各算一次后结案。
  const closed = await h.command<Recall>('brand', 'close-recall',
    {recall: recall.id, version: recall.revision, document: 'close'});
  assert.equal(closed.status, 'closed');
  const progress = await h.get<{progress: {accountedFor: boolean}[]}>('/desk/recall/C1', 'brand');
  assert.equal(progress.progress[0]?.accountedFor, true);
});

test('转发段短缺与拒收在召回中逐段核对，缺件不会被下段到货抵消', async t => {
  const h = await bench();
  t.after(h.dispose);
  const lot = await release(h, await ready(h));
  await centerNetwork(h);
  await deliverToCenter(h, lot, 20);
  const leg = await h.command<Forwarding>('center', 'forward-stock', forwardBody(lot, 12, 'RA', 'F1'));
  // 签收 10、拒收 1、短缺 1。
  const ack = await h.command<Forwarding>('shopA', 'sign-forwarding',
    forwardReceiptBody(h, leg, lot, 10, 1));
  const recall = await h.command<Recall>('brand', 'raise-recall', {
    recall: 'C1', scope: {kind: 'lot', ref: lot.id}, reason: '召回核对短缺',
  });
  // 门店处置自己实收的 10 件（处置凭据有自己的版本，转发单另计版本）。
  await h.command('shopA', 'file-recovery', {
    recovery: 'R1', forwarding: leg.id, lot: lot.id, version: ack.revision,
    location: 'destination', action: 'secured', units: 10,
    occurredAt: h.at(), reference: 'shop-proof',
  });
  // 未结案：拒收未退回、短缺待查、中心其余在库未隔离。
  await h.rejected('brand', 'close-recall',
    {recall: recall.id, version: recall.revision, document: 'close'}, 409, 'recall_open_items');
  // 拒收 1 件实物退回中心并隔离处置。
  const afterShop = await h.get<{revision: number}>('/desk/forwarding/'+leg.id, 'center');
  const legReturn = await h.command<LegReturn>('shopA', 'confirm-return', {
    forwarding: leg.id, version: afterShop.revision, lot: lot.id, units: 1,
    returnedAt: h.at(), reference: 'return-1', legReturn: 'LR1',
  });
  const currentRevision = await h.get<{revision: number}>('/desk/forwarding/'+leg.id, 'center');
  await h.command('center', 'file-recovery', {
    recovery: 'R2', forwarding: leg.id, lot: lot.id, version: currentRevision.revision,
    location: 'center', action: 'secured', units: 1,
    occurredAt: h.at(), reference: 'hub-return-proof',
  });
  assert.ok(legReturn.id);
  // 短缺 1 件核定损失核销。
  await h.command<ShortageCase>('brand', 'resolve-shortage', {
    lot: lot.id, leg: 'F1', units: 1, conclusion: 'loss',
    reference: 'loss-1', document: 'doc-1', note: '运输灭失', shortageCase: 'SC1',
  });
  // 中心其余在库 9 件（8 未动用 + 1 拒收退回）隔离，工厂未发出 40 件隔离。
  await h.command('center', 'confirm-center-containment', {
    recall: recall.id, lot: lot.id, center: 'hub', units: 9,
    containment: 'CC1', manifest: 'hub-count',
  });
  const lotState = (await lotTrace(h)).lot;
  await h.command('warehouse', 'confirm-containment', {
    recall: recall.id, lot: lot.id, version: lotState.revision,
    containment: 'P1', units: 40, manifest: 'plant-count',
  });
  const closed = await h.command<Recall>('brand', 'close-recall',
    {recall: recall.id, version: recall.revision, document: 'close'});
  assert.equal(closed.status, 'closed');
});
