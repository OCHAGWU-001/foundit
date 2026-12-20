const {pi,json}=require('../_pi');
module.exports=async(req,res)=>{
  if(req.method!=='POST')return json(res,405,{error:'POST only'});
  const {paymentId}=req.body||{};
  if(!paymentId)return json(res,400,{error:'paymentId required'});
  try{
    const payment=await pi(`/payments/${paymentId}`,{method:'GET'});
    if(payment.direction!=='user_to_app')return json(res,400,{error:'Not a user-to-app payment'});
    const approved=await pi(`/payments/${paymentId}/approve`,{});
    return json(res,200,{ok:true,payment:approved});
  }catch(e){return json(res,e.status||500,{error:e.message});}
};
