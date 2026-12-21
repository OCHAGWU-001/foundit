'use strict';
// Pi Platform API client + shared HTTP guards (rate limit, body size).
// Rate limiting is in-memory per server instance: it blunts enumeration /
// quota-burn from one source at zero Redis cost, but is NOT a distributed
// limit (each Vercel instance has its own buckets and x-forwarded-for can
// be spoofed off-platform). A platform WAF/firewall rule is the real
// distributed control; see audit report.
const PI_API_BASE='https://api.minepi.com/v2';
function json(res,status,obj,headers){
  res.status(status);
  if(res.setHeader){
    res.setHeader('Content-Type','application/json');
    // API responses are private/payment data unless a caller explicitly
    // overrides (public tag view only).
    res.setHeader('Cache-Control','no-store');
    if(headers) for(const k of Object.keys(headers)) res.setHeader(k,headers[k]);
  }
  res.end(JSON.stringify(obj));
}
async function pi(path,{method='POST',body,key=true,token}={}){
  const headers={'Content-Type':'application/json'};
  if(token)headers.Authorization=`Bearer ${token}`;
  else if(key){ if(!process.env.PI_API_KEY) throw Object.assign(new Error('PI_API_KEY not configured'),{status:503,code:'pi_not_configured'}); headers.Authorization=`Key ${process.env.PI_API_KEY}`; }
  const ctrl=new AbortController(); const timer=setTimeout(()=>ctrl.abort(),10000);
  let r,data;
  try{
    r=await fetch(`${PI_API_BASE}${path}`,{method,headers,body:body?JSON.stringify(body):undefined,signal:ctrl.signal});
    data=await r.json().catch(()=>({}));
  }catch(e){
    if(e&&e.name==='AbortError') throw Object.assign(new Error('Pi Platform API timed out'),{status:504,code:'pi_timeout'});
    // Never leak upstream/network error text (URLs, DNS, internals) to clients.
    throw Object.assign(new Error('Pi Platform API unavailable'),{status:502,code:'pi_unavailable'});
  }finally{ clearTimeout(timer); }
  if(!r.ok){
    const messages={400:'Pi rejected the request',401:'Pi sign-in could not be verified',403:'Pi request forbidden',404:'Pi payment not found',409:'Pi payment conflict',429:'Pi Platform API rate limited'};
    throw Object.assign(new Error(messages[r.status]||'Pi Platform API error'),{status:r.status,code:'pi_api_error'});
  }
  return data;
}
// --- in-memory fixed-window rate limit -----------------------------------
const buckets=new Map();
const MAX_BUCKETS=10000;
function clientIp(req){
  const h=(req&&req.headers)||{};
  const raw=String(h['x-real-ip']||h['x-vercel-forwarded-for']||h['x-forwarded-for']||'').split(',')[0].trim();
  if(raw) return raw.slice(0,64);
  const addr=req&&req.socket&&req.socket.remoteAddress;
  return addr?String(addr).slice(0,64):'unknown';
}
function rateLimitedKey(key,limit,windowMs,nowMs){
  const now=nowMs||Date.now();
  let b=buckets.get(key);
  if(!b||now>=b.reset){
    if(!b&&buckets.size>=MAX_BUCKETS){
      for(const [k,v] of buckets) if(now>=v.reset) buckets.delete(k);
      // Fail closed rather than grow memory / lose the limit under IP flood.
      if(buckets.size>=MAX_BUCKETS) return true;
    }
    b={count:0,reset:now+(windowMs||60000)};
    buckets.set(key,b);
  }
  b.count++;
  return b.count>limit;
}
function rateLimited(req,bucket,limit,windowMs){
  return rateLimitedKey(`${bucket}:${clientIp(req)}`,limit,windowMs);
}
function tooMany(res){ return json(res,429,{error:'Too many requests. Please wait a minute and retry.',code:'rate_limited'}); }
// Vercel parses JSON before the handler runs (platform cap ~4.5MB); reject
// anything far larger than these endpoints ever need before auth/Pi/Redis.
const MAX_BODY_BYTES=16384;
function bodyError(req){
  const body=req&&req.body;
  if(body===undefined||body===null) return null;
  if(typeof body!=='object'||Array.isArray(body)) return 'JSON object body required';
  try{ if(JSON.stringify(body).length>MAX_BODY_BYTES) return 'Request body too large'; }
  catch(e){ return 'Invalid request body'; }
  return null;
}
function bodyRejected(req,res){
  const err=bodyError(req);
  if(!err) return false;
  json(res,err==='Request body too large'?413:400,{error:err,code:'bad_body'});
  return true;
}
module.exports={pi,json,clientIp,rateLimited,rateLimitedKey,tooMany,bodyError,bodyRejected,MAX_BODY_BYTES};
