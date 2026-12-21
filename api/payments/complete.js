const {pi,json,rateLimited,rateLimitedKey,tooMany,bodyRejected}=require('../_pi');
// Server-side completion (Phase III). Idempotent for SDK retries; the txid
// must match the payment's own blockchain transaction when Pi has one.
module.exports=async(req,res)=>{
  if(req.method!=='POST')return json(res,405,{error:'POST only'});
  if(rateLimited(req,'payments-complete',120,60000))return tooMany(res);
  if(bodyRejected(req,res))return undefined;
  const paymentId=String((req.body||{}).paymentId||'').trim();
  const txid=String((req.body||{}).txid||'').trim();
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(paymentId)||!/^[A-Za-z0-9_-]{1,128}$/.test(txid))
    return json(res,400,{error:'valid paymentId and txid required'});
  if(rateLimitedKey('payments-complete:'+paymentId,60,60000))return tooMany(res);
  try{
    const payment=await pi(`/payments/${encodeURIComponent(paymentId)}`,{method:'GET'});
    if(payment.direction!=='user_to_app')return json(res,400,{error:'Not a user-to-app payment'});
    if(payment.status&&payment.status.developer_completed)
      return json(res,200,{ok:true,alreadyCompleted:true,paymentId});
    if(payment.status&&(payment.status.cancelled||payment.status.user_cancelled))
      return json(res,409,{error:'Payment was cancelled'});
    if(payment.transaction&&payment.transaction.txid&&payment.transaction.txid!==txid)
      return json(res,400,{error:'txid does not match this payment'});
    await pi(`/payments/${encodeURIComponent(paymentId)}/complete`,{body:{txid}});
    return json(res,200,{ok:true,paymentId,txid});
  }catch(e){return json(res,e.status||500,{error:e.message});}
};
