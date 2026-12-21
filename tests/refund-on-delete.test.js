const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path');
const L=require('../logic.js');
const app=fs.readFileSync(path.join(__dirname,'..','app.js'),'utf8');
test('funded paused tag: refund requested pending, full funded amount',()=>{
 const r=L.refundOnDelete({id:'t-1',status:'paused',owner:'9JA360',reward:10,funding:{paymentId:'pay-1',txid:'tx-1',amount:10.5}},'9JA360');
 assert.equal(r.eligible,true); assert.equal(r.refundNeeded,true);
 assert.equal(r.amount,10.5); assert.equal(r.status,'requested_pending_operator_payout');
 assert.match(r.label,/Not sent yet/);
});
test('demo tag no refund; active/finder-involved tag not eligible',()=>{
 assert.equal(L.refundOnDelete({id:'t-1',status:'paused',owner:'9JA360',reward:10,demo:true},'9JA360').status,'no_refund_demo');
 assert.equal(L.refundOnDelete({id:'t-1',status:'active',owner:'9JA360',reward:10},'9JA360').eligible,false);
 // a finder already reported it: delete+refund would orphan the finder reward
 assert.equal(L.refundOnDelete({id:'t-1',status:'revoked',owner:'9JA360',reward:10,foundReport:{city:'Lagos'}},'9JA360').eligible,false);
 assert.equal(L.canDeleteLocalTag({id:'t-1',status:'revoked',owner:'9JA360',foundReport:{city:'Lagos'}},'9JA360'),false);
});
test('legacy tag without payment record: unverified, never promised',()=>{
 const r=L.refundOnDelete({id:'t-1',status:'revoked',owner:'9JA360',reward:10},'9JA360');
 assert.equal(r.status,'requested_payment_unverified'); assert.equal(r.amount,10.5);
});
test('app captures paymentId and shows refund status, no fake refund',()=>{
 assert.match(app,/paymentId:pid,txid,amount/);
 assert.match(app,/refund-request/);
 assert.match(app,/fi_refund_requests/);
 assert.match(app,/Not sent yet/);
 assert.match(app,/refund_sent_automatic/);assert.match(app,/data-approve-refund/);
});

// --- refund-request endpoint (mocked Pi Platform API) ---
process.env.PI_API_KEY='test-server-key';
const refundRequest=require('../api/payments/refund-request.js');
function mockRes(){ return {statusCode:null,body:null,status(c){this.statusCode=c;return this;},setHeader(){},end(s){this.body=JSON.parse(s);}}; }
function stubPi(payment){
  global.fetch=async(url)=>{
    const data=String(url).endsWith('/me')?{uid:'uid-1',username:'9JA360'}:payment;
    return {ok:true,status:200,json:async()=>data};
  };
}
const goodPayment={identifier:'pay-1',user_uid:'uid-1',amount:10.5,direction:'user_to_app',network:'Pi Mainnet',
  metadata:{kind:'reward_escrow',tagCode:'ITEM1'},
  status:{developer_approved:true,transaction_verified:true,developer_completed:true,cancelled:false,user_cancelled:false},
  transaction:{txid:'tx-1',verified:true}};
test('endpoint verifies original payment, automatic refund pending when outgoing wallet not configured',async ()=>{
  stubPi(goodPayment);
  const res=mockRes();
  await refundRequest({method:'POST',headers:{authorization:'Bearer tok'},body:{itemId:'ITEM1',paymentId:'pay-1',amount:10.5}},res);
  assert.equal(res.statusCode,202);
  assert.equal(res.body.refundStatus,'requested_pending_operator_payout');
  assert.equal(res.body.refundSent,false);
  assert.equal(res.body.stored,false);
});
test('endpoint rejects other user / wrong amount / incomplete payment',async ()=>{
  stubPi({...goodPayment,user_uid:'someone-else'});
  let res=mockRes();
  await refundRequest({method:'POST',headers:{authorization:'Bearer tok'},body:{itemId:'ITEM1',paymentId:'pay-1',amount:10.5}},res);
  assert.equal(res.statusCode,403);
  stubPi(goodPayment); res=mockRes();
  await refundRequest({method:'POST',headers:{authorization:'Bearer tok'},body:{itemId:'ITEM1',paymentId:'pay-1',amount:999}},res);
  assert.equal(res.statusCode,400);
  stubPi({...goodPayment,status:{...goodPayment.status,developer_completed:false}}); res=mockRes();
  await refundRequest({method:'POST',headers:{authorization:'Bearer tok'},body:{itemId:'ITEM1',paymentId:'pay-1',amount:10.5}},res);
  assert.equal(res.statusCode,400);
  res=mockRes();
  await refundRequest({method:'POST',headers:{},body:{paymentId:'pay-1'}},res);
  assert.equal(res.statusCode,401);
});

test('automatic refund sends immediately when outgoing wallet ready, idempotent key from paymentId',async ()=>{
  const {makeRefundHandler}=require('../api/_refund.js');
  let seen=null;
  const handler=makeRefundHandler(
    {fundingKind:goodPayment.metadata.kind,metadataField:Object.keys(goodPayment.metadata).find(k=>k!=='kind'),itemField:'itemId',payoutKind:'test_payout',memoLabel:'Test refund'},
    {piJson:{pi:async(path)=>path==='/me'?{uid:'uid-1'}:goodPayment,json:(res,c,b)=>{res.statusCode=c;res.body=b;}},
     executePayout:async(args)=>{seen=args;return {paymentId:'refund-pay-1',txid:'refund-tx-1',network:'mainnet'};},payoutDeps:{}});
  const res=mockRes();
  await handler({method:'POST',headers:{authorization:'Bearer x'},body:{itemId:Object.values(goodPayment.metadata)[1],paymentId:'pay-1',amount:goodPayment.amount}},res);
  assert.equal(res.statusCode,200);
  assert.equal(res.body.refundSent,true);
  assert.equal(res.body.refundStatus,'refund_sent_automatic');
  assert.equal(seen.input.idempotencyKey,'refund-pay-1');
  assert.equal(seen.input.uid,'uid-1');
});


test('client refund fetch times out and restores the Approve button (no Approving hang)',()=>{
 assert.match(app,/REFUND_TIMEOUT_MS=20000/);
 assert.match(app,/AbortController/);
 assert.match(app,/signal:ctrl\?ctrl\.signal:undefined/);
 assert.match(app,/ensurePiAuthWithTimeout/);
 assert.match(app,/Refund check timed out — still pending, not sent yet/);
 assert.match(app,/finally\{\s*if\(b\.isConnected\)\{ b\.disabled=false; b\.textContent='Approve automatic refund'; \}/);
 assert.equal((app.match(/fetch\('\/api\/payments\/refund-request'/g)||[]).length,1); // only inside refundFetch
});
