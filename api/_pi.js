const PI_API_BASE='https://api.minepi.com/v2';
function json(res,status,obj){res.status(status).setHeader('Content-Type','application/json');res.end(JSON.stringify(obj));}
async function pi(path,{method='POST',body,key=true,token}={}){
  const headers={'Content-Type':'application/json'};
  if(token)headers.Authorization=`Bearer ${token}`;
  else if(key){ if(!process.env.PI_API_KEY) throw Object.assign(new Error('PI_API_KEY not configured'),{status:503}); headers.Authorization=`Key ${process.env.PI_API_KEY}`; }
  const ctrl=new AbortController(); const timer=setTimeout(()=>ctrl.abort(),10000);
  let r;
  try{ r=await fetch(`${PI_API_BASE}${path}`,{method,headers,body:body?JSON.stringify(body):undefined,signal:ctrl.signal}); }
  catch(e){ if(e&&e.name==='AbortError') throw Object.assign(new Error('Pi Platform API timed out'),{status:504}); throw e; }
  finally{ clearTimeout(timer); }
  const data=await r.json().catch(()=>({}));
  if(!r.ok) throw Object.assign(new Error(data.error||'Pi Platform API error'),{status:r.status,data});
  return data;
}
module.exports={pi,json};
