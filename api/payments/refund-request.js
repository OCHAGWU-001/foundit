const {pi,json}=require('../_pi');
// Refund-on-delete request verification for FoundIt.
// Pi payments cannot be reversed automatically: a refund is a NEW
// App-to-User payout from the outgoing app wallet, made by the operator
// after checking this request. This endpoint only verifies that the
// signed-in user really made the original completed User-to-App payment
// for this item. It does NOT send Pi and does NOT store the request
// (no database yet) — the client keeps the request + status locally and
// the operator pays out via the admin-guarded A2U flow once the outgoing
// wallet is approved and funded. Never report a refund as sent from here.
module.exports=async(req,res)=>{
  if(req.method!=='POST')return json(res,405,{error:'POST only'});
  const token=(req.headers.authorization||'').replace('Bearer ','');
  if(!token)return json(res,401,{error:'Missing Pi access token'});
  const {itemId,paymentId,amount}=req.body||{};
  if(!paymentId)return json(res,400,{error:'paymentId required'});
  try{
    const me=await pi('/me',{method:'GET',token});
    const payment=await pi(`/payments/${paymentId}`,{method:'GET'});
    if(payment.direction!=='user_to_app')return json(res,400,{error:'Not a user-to-app payment'});
    if(payment.user_uid!==me.uid)return json(res,403,{error:'Payment belongs to a different user'});
    if(!payment.metadata||payment.metadata.kind!=='reward_escrow')return json(res,400,{error:'Payment is not a reward_escrow payment for this app'});
    if(itemId&&payment.metadata.tagCode&&String(payment.metadata.tagCode)!==String(itemId))return json(res,400,{error:'Payment does not match this item'});
    if(payment.status&&(payment.status.cancelled||payment.status.user_cancelled))return json(res,400,{error:'Original payment was cancelled'});
    if(!(payment.status&&payment.status.developer_completed&&payment.status.transaction_verified&&payment.transaction&&payment.transaction.txid))
      return json(res,400,{error:'Original payment is not completed/verified yet'});
    if(amount!==undefined&&Math.abs(Number(amount)-Number(payment.amount))>0.0001)
      return json(res,400,{error:'Refund amount must equal the original funded amount'});
    return json(res,202,{ok:true,verifiedPayment:true,stored:false,refundSent:false,
      refundStatus:'requested_pending_operator_payout',paymentId,amount:Number(payment.amount),
      network:payment.network||null,
      note:'Refund requested and original payment verified. Refund NOT sent yet: operator must pay it as an App-to-User payout from the outgoing app wallet.'});
  }catch(e){return json(res,e.status||500,{error:e.message});}
};
