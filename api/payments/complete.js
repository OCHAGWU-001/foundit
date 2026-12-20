const {pi,json}=require('../_pi');
module.exports=async(req,res)=>{
  if(req.method!=='POST')return json(res,405,{error:'POST only'});
  const {paymentId,txid}=req.body||{};
  if(!paymentId||!txid)return json(res,400,{error:'paymentId and txid required'});
  try{
    const payment=await pi(`/payments/${paymentId}`,{method:'GET'});
    if(payment.status?.developer_completed)return json(res,200,{ok:true,alreadyCompleted:true,payment});
    const completed=await pi(`/payments/${paymentId}/complete`,{body:{txid}});
    return json(res,200,{ok:true,payment:completed});
  }catch(e){return json(res,e.status||500,{error:e.message});}
};
