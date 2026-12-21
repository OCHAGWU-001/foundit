const {pi,json,rateLimited,tooMany}=require('./_pi');
module.exports=async(req,res)=>{
  if(req.method!=='POST')return json(res,405,{error:'POST only'});
  if(rateLimited(req,'verify',60,60000))return tooMany(res);
  const token=(req.headers.authorization||'').replace('Bearer ','');
  if(!token||token.length>4096)return json(res,401,{error:'Missing Pi access token'});
  try{ const me=await pi('/me',{method:'GET',token}); return json(res,200,{uid:me.uid,username:me.username||null}); }
  catch(e){ return json(res,e.status||500,{error:e.message}); }
};
