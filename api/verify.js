const {pi,json}=require('./_pi');
module.exports=async(req,res)=>{
  if(req.method!=='POST')return json(res,405,{error:'POST only'});
  const token=(req.headers.authorization||'').replace('Bearer ','');
  if(!token)return json(res,401,{error:'Missing Pi access token'});
  try{ const me=await pi('/me',{method:'GET',token}); return json(res,200,{uid:me.uid,username:me.username||null}); }
  catch(e){ return json(res,e.status||500,{error:e.message}); }
};
