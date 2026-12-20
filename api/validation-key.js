// Serves Pi domain-ownership validation key from Vercel env only.
// Set PI_VALIDATION_KEY in Vercel project env (never commit/log the value).
module.exports=(req,res)=>{
  const key=process.env.PI_VALIDATION_KEY;
  if(!key){res.statusCode=404;res.setHeader('Content-Type','text/plain');return res.end('not configured');}
  res.statusCode=200;res.setHeader('Content-Type','text/plain; charset=utf-8');
  res.setHeader('Cache-Control','no-store');return res.end(key);
};
