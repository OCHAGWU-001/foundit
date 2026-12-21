const {pi,json,rateLimited,rateLimitedKey,tooMany,bodyRejected}=require('../_pi');
// Server-side approval (Phase I). Idempotent: the Pi SDK re-invokes the
// approval callback roughly every 10s on failure, so an already-approved
// payment returns ok instead of erroring and stalling the payment UI.
module.exports=async(req,res)=>{
  if(req.method!=='POST')return json(res,405,{error:'POST only'});
  // SDK retries ~every 10s: limits are generous, they only blunt spam
  // fan-out into the Pi Platform API (2-3 calls per request).
  if(rateLimited(req,'payments-approve',120,60000))return tooMany(res);
  if(bodyRejected(req,res))return undefined;
  const paymentId=String((req.body||{}).paymentId||'').trim();
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(paymentId))return json(res,400,{error:'valid paymentId required'});
  if(rateLimitedKey('payments-approve:'+paymentId,60,60000))return tooMany(res);
  try{
    const payment=await pi(`/payments/${encodeURIComponent(paymentId)}`,{method:'GET'});
    if(payment.direction!=='user_to_app')return json(res,400,{error:'Not a user-to-app payment'});
    if(!payment.metadata||payment.metadata.kind!=='reward_escrow')return json(res,400,{error:'Payment is not a reward_escrow payment for this app'});
    const token=(req.headers.authorization||'').replace('Bearer ','');
    if(token.length>4096)return json(res,401,{error:'Invalid Pi access token'});
    if(token){
      const me=await pi('/me',{method:'GET',token});
      if(payment.user_uid!==me.uid)return json(res,403,{error:'Payment belongs to a different user'});
    }
    if(payment.status&&(payment.status.cancelled||payment.status.user_cancelled))return json(res,409,{error:'Payment was cancelled'});
    if(payment.status&&payment.status.developer_approved)
      return json(res,200,{ok:true,alreadyApproved:true,paymentId,amount:Number(payment.amount)});
    const approved=await pi(`/payments/${encodeURIComponent(paymentId)}/approve`,{});
    return json(res,200,{ok:true,paymentId,amount:Number(approved.amount??payment.amount)});
  }catch(e){return json(res,e.status||500,{error:e.message});}
};
