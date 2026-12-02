import assert from 'node:assert/strict';
import {bench,centerNetwork,deliverToCenter,forwardBody,forwardReceiptBody,loadBody,lotTrace,
  ready,receiver,release,receiptBody} from './harness.js';
import type {Dispatch} from '../src/market/dispatch.js';
import type {Forwarding} from '../src/market/forwarding.js';

const h=await bench();
try {
  const seed=await ready(h);
  const lot=await release(h,seed);
  await receiver(h);
  const dispatch=await h.command<Dispatch>('warehouse','dispatch',loadBody(lot,30),'dispatch-first');
  const signed=await h.command<Dispatch>('recipient','sign-dispatch',receiptBody(h,dispatch,lot,30,0));
  assert.equal(signed.arrival?.lines[0]?.received,30);
  assert.equal((await lotTrace(h)).inventory.shippable,30);
  await h.command('brand','raise-recall',{recall:'C1',scope:{kind:'artwork',ref:seed.artwork.id},reason:'标签印件复核'});
  const publicLot=await h.get<{advice:string;label:{lines:string[]}}>('/trace/lot/'+lot.id);
  assert.equal(publicLot.advice,'停止销售并联系委托方');
  assert.equal(publicLot.label.lines.length,2);
  const current=(await lotTrace(h)).lot;
  await h.command('warehouse','confirm-containment',{
    recall:'C1',lot:lot.id,version:current.revision,containment:'P1',units:30,manifest:'physical-inventory',
  });
  await h.command('recipient','file-recovery',{
    recovery:'RC1',dispatch:dispatch.id,lot:lot.id,version:2,units:30,location:'destination',
    action:'secured',occurredAt:h.at(),reference:'local-proof',
  });
  await h.command('brand','close-recall',{recall:'C1',version:1,document:'closed-proof'});

  // 配送中心多段流转：工厂→中心→门店，拒收实物退回后改送，逐段签收不重复计产量。
  const lot2=await release(h,seed,'L2');
  await centerNetwork(h);
  await deliverToCenter(h,lot2,40,'dc-center');
  const first=await h.command<Forwarding>('center','forward-stock',
    forwardBody(lot2,20,'RA','leg-1'),'forward-first');
  const ack=await h.command<Forwarding>('shopA','sign-forwarding',
    forwardReceiptBody(h,first,lot2,15,5));
  assert.deepEqual(ack.arrival?.lines.map(l=>[l.received,l.refused,l.short]),[[15,5,0]]);
  // 退回前不能改送。
  const before=await h.get<{centerStock:{center:string;onHand:number}[]}>('/desk/lot-chain/L2','brand');
  assert.equal(before.centerStock.find(s=>s.center==='hub')?.onHand,20);
  await h.command('shopA','confirm-return',{
    forwarding:first.id,version:ack.revision,lot:lot2.id,units:5,
    returnedAt:h.at(),reference:'return-proof',legReturn:'LR-1',
  });
  const redirect=await h.command<Forwarding>('center','forward-stock',
    forwardBody(lot2,5,'RB','leg-2','return-proof'),'forward-redirect');
  await h.command('shopB','sign-forwarding',
    forwardReceiptBody(h,redirect,lot2,5,0,'二号门店收货口'));
  // 首段产量只算一次：工厂 allocated 仍是 40，门店各见各段。
  assert.equal((await lotTrace(h,'L2')).inventory.allocated,40);
  const shopA=await h.get<{legs:{destination:string}[]}>('/desk/lot-chain/L2','shopA');
  assert.ok(!shopA.legs.some(leg=>leg.destination==='shop-b'));

  await h.reboot();
  assert.deepEqual(await h.get('/trace/lot/'+lot.id),publicLot);
  assert.deepEqual(await h.command('warehouse','dispatch',loadBody(lot,30),'dispatch-first'),dispatch);
  assert.deepEqual(
    await h.command('center','forward-stock',forwardBody(lot2,5,'RB','leg-2','return-proof'),'forward-redirect'),
    redirect);
  const status=await h.get<{recall:{status:string};progress:{accountedFor:boolean}[]}>('/desk/recall/C1','brand');
  assert.equal(status.recall.status,'closed');
  assert.equal(status.progress[0]?.accountedFor,true);
  console.log(JSON.stringify({
    lot:lot.id,received:signed.arrival?.lines[0]?.received,
    checks:['签署委托并双签标签','检验放行及门店签收','按实物结清召回','中心转发拒收改送逐段签收',
      '门店分段可见且重启后凭证一致'],
  }));
} finally {
  await h.dispose();
}
