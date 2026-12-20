const {pi,json}=require('../_pi');
// App-to-User payout. Production: only after owner-confirmed handover/dispute decision,
// with app wallet funded. Guarded by ADMIN_SECRET so public clients cannot drain the app wallet.
module.exports=async(req,res)=>{
  if(req.method!=='POST')return json(res,405,{error:'POST only'});
  if(!process.env.ADMIN_SECRET||req.headers['x-admin-secret']!==process.env.ADMIN_SECRET)
    return json(res,403,{error:'Payout requires operator approval (admin secret). Demo mode: simulated client-side.'});
  const {tagCode,amount,uid}=req.body||{};
  if(!tagCode||!uid||!(Number(amount)>0))return json(res,400,{error:'tagCode, uid and positive amount required'});
  try{
    const payment=await pi('/payments',{body:{payment:{amount:Number(amount),memo:`FoundIt reward ${tagCode}`.slice(0,120),metadata:{tagCode,kind:'reward_payout'},uid}}});
    return json(res,200,{ok:true,payment,note:'A2U payment created; submit blockchain transaction from app wallet then complete via /api/payments/complete.'});
  }catch(e){return json(res,e.status||500,{error:e.message});}
};
