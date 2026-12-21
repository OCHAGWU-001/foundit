const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path');
const app=fs.readFileSync(path.join(__dirname,'..','app.js'),'utf8');

test('client: approval failure never settles while Pi overlay open',()=>{
  assert.match(app,/paymentPost\('\/api\/payments\/approve'/);
  assert.match(app,/approval pending/);
  assert.doesNotMatch(app,/Payment approval failed/);
});
test('client: paid-on-chain completion failure keeps item (completionPending)',()=>{
  assert.match(app,/completionPending:true/);
  assert.match(app,/paymentPost\('\/api\/payments\/complete'/);
});
test('client: double-submit + concurrent payment + auth dedupe guards',()=>{
  assert.match(app,/paymentInFlight/);
  assert.match(app,/btn\.disabled=true/);
  assert.match(app,/authInFlight/);
});

// --- server approve/complete idempotency (mocked Pi Platform API) ---
process.env.PI_API_KEY='test-key';
const approve=require('../api/payments/approve.js');
const complete=require('../api/payments/complete.js');
function mockRes(){ return {statusCode:null,body:null,status(c){this.statusCode=c;return this;},setHeader(){},end(s){this.body=JSON.parse(s);}}; }
const base={identifier:'pay-1',user_uid:'uid-1',amount:0.105,direction:'user_to_app',
  metadata:{kind:'reward_escrow'},
  status:{developer_approved:false,transaction_verified:false,developer_completed:false,cancelled:false,user_cancelled:false},
  transaction:null};
function stub(payment,calls){
  global.fetch=async(url,opts={})=>{
    calls.push(String(url));
    let data=payment;
    if(String(url).endsWith('/me')) data={uid:'uid-1',username:'9JA360'};
    else if(String(url).endsWith('/approve')) data={...payment,status:{...payment.status,developer_approved:true}};
    else if(String(url).endsWith('/complete')) data={...payment,status:{...payment.status,developer_completed:true}};
    return {ok:true,status:200,json:async()=>data};
  };
}
test('approve: happy path, then already-approved is idempotent ok',async ()=>{
  let calls=[]; stub(base,calls); let res=mockRes();
  await approve({method:'POST',headers:{authorization:'Bearer tok'},body:{paymentId:'pay-1'}},res);
  assert.equal(res.statusCode,200); assert.equal(res.body.ok,true);
  calls=[]; stub({...base,status:{...base.status,developer_approved:true}},calls); res=mockRes();
  await approve({method:'POST',headers:{authorization:'Bearer tok'},body:{paymentId:'pay-1'}},res);
  assert.equal(res.statusCode,200); assert.equal(res.body.alreadyApproved,true);
  assert.equal(calls.some(u=>u.endsWith('/approve')),false);
});
test('approve: cancelled / wrong kind / bad id rejected',async ()=>{
  stub({...base,status:{...base.status,user_cancelled:true}},[]); let res=mockRes();
  await approve({method:'POST',headers:{},body:{paymentId:'pay-1'}},res);
  assert.equal(res.statusCode,409);
  stub({...base,metadata:{kind:'other'}},[]); res=mockRes();
  await approve({method:'POST',headers:{},body:{paymentId:'pay-1'}},res);
  assert.equal(res.statusCode,400);
  res=mockRes();
  await approve({method:'POST',headers:{},body:{paymentId:'../etc'}},res);
  assert.equal(res.statusCode,400);
});
test('complete: happy, already-completed idempotent, txid mismatch rejected',async ()=>{
  const paid={...base,status:{...base.status,developer_approved:true,transaction_verified:true},transaction:{txid:'tx-1',verified:true}};
  stub(paid,[]); let res=mockRes();
  await complete({method:'POST',headers:{},body:{paymentId:'pay-1',txid:'tx-1'}},res);
  assert.equal(res.statusCode,200); assert.equal(res.body.ok,true);
  stub({...paid,status:{...paid.status,developer_completed:true}},[]); res=mockRes();
  await complete({method:'POST',headers:{},body:{paymentId:'pay-1',txid:'tx-1'}},res);
  assert.equal(res.statusCode,200); assert.equal(res.body.alreadyCompleted,true);
  stub(paid,[]); res=mockRes();
  await complete({method:'POST',headers:{},body:{paymentId:'pay-1',txid:'tx-OTHER'}},res);
  assert.equal(res.statusCode,400);
});
