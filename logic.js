(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.FoundItLogic = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const ITEM_TYPES = ['Bag / luggage','Keys','Pet','Passport holder','Phone','Wallet / purse','Backpack','Instrument','Other'];
  const FEE_RATE = 0.05;
  // Ransom / extortion / scam screening for finder messages
  const RANSOM = ['ransom','pay me more','send money first','wire transfer','gift card','seed phrase','passphrase','password','otp','bank transfer','western union','pay or','or else','threat'];
  function clean(s){return String(s||'').trim();}
  function makeTagCode(rand){
    const chars='ABCDEFGHJKMNPQRSTUVWXYZ23456789'; let out='FI-';
    const r = rand || Math.random;
    for(let i=0;i<6;i++) out+=chars[Math.floor(r()*chars.length)%chars.length];
    return out;
  }
  function normaliseCode(s){ return clean(s).toUpperCase().replace(/\s+/g,''); }
  function isValidCode(s){ return /^FI-[A-Z0-9]{6}$/.test(normaliseCode(s)); }
  function screenMessage(text){
    const t=clean(text).toLowerCase();
    const hit=RANSOM.find(w=>t.includes(w));
    return hit?{ok:false,reason:`Blocked: message looks like ransom/scam ("${hit}"). Rewards are fixed in advance — never demand extra payment.`}:{ok:true};
  }
  function validateTag(t){
    const errors=[];
    if(!ITEM_TYPES.includes(t.itemType)) errors.push('Choose an item type.');
    if(clean(t.label).length<3) errors.push('Give the tag a short private label (only you see it).');
    if(clean(t.label).length>60) errors.push('Label too long (60 max).');
    const reward=Number(t.reward);
    if(!Number.isFinite(reward)||reward<0.1||reward>1000) errors.push('Reward must be between 0.1 and 1000 Pi.');
    // Privacy guard: label must not contain phone/email/address-like data
    if(/@|\+?\d[\d\s-]{7,}\d/.test(clean(t.label))) errors.push('Do not put phone/email in the label — contact stays private by design.');
    return {ok:errors.length===0,errors};
  }
  function validateFoundReport(r){
    const errors=[];
    if(!isValidCode(r.code)) errors.push('Enter a valid tag code like FI-ABC234.');
    if(clean(r.city).length<2) errors.push('City (coarse location only) is required.');
    if(clean(r.city).length>60) errors.push('City only — no street address, for your safety.');
    if(clean(r.message).length<10) errors.push('Tell the owner briefly where/how you found it (10+ characters).');
    if(/@|\+?\d[\d\s-]{7,}\d/.test(clean(r.message))) errors.push('Do not put phone/email in the message — contact stays private by design.');
    const s=screenMessage(r.message); if(!s.ok) errors.push(s.reason);
    return {ok:errors.length===0,errors};
  }
  function fundingAmount(reward){const r=Number(reward);return Math.round((r+r*FEE_RATE)*10000)/10000;}
  // Voluntary PUBLIC Pi payout address (21 Dec 2026): while Pi outgoing
  // (A2U) approval is blocked, a finder/refund recipient may voluntarily
  // give their public wallet address so the operator can pay manually
  // from the receiving (WRP) wallet. Strict Stellar StrKey validation:
  // 'G' + 55 base32 chars (A-Z2-7), version byte 48, CRC16-XModem
  // checksum — implemented here so client and server share it with no
  // extra dependency. Secret seeds ('S...'), muxed ('M...'), lowercase
  // and malformed strings are rejected. NEVER ask for a seed/passphrase.
  const B32='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  function isValidPayoutAddress(v){
    const s=typeof v==='string'?v.trim():'';
    if(!/^G[A-Z2-7]{55}$/.test(s)) return false;
    const bytes=[]; let bits=0, acc=0;
    for(const ch of s){
      acc=(acc<<5)|B32.indexOf(ch); bits+=5;
      if(bits>=8){ bits-=8; bytes.push((acc>>bits)&255); }
    }
    if(bytes.length!==35||bytes[0]!==48) return false;
    let crc=0;
    for(let i=0;i<33;i++){
      crc^=bytes[i]<<8;
      for(let j=0;j<8;j++) crc=(crc&0x8000)?(((crc<<1)^0x1021)&0xffff):((crc<<1)&0xffff);
    }
    return crc===(bytes[33]|(bytes[34]<<8));
  }
  // Returns null when absent/valid, else a user-safe error (never echoes
  // the submitted value back, so a pasted seed is not reflected/stored).
  function payoutAddressError(v){
    if(v===undefined||v===null||String(v).trim()==='') return null;
    return isValidPayoutAddress(v)?null:
      'That is not a valid public Pi address. It must start with G and be 56 characters — public address only, NEVER your seed phrase/passphrase.';
  }
  // tag lifecycle: active -> found -> handover -> returned -> rewarded ; active<->paused ; any->revoked
  const TRANSITIONS={active:['found','paused','revoked'],paused:['active','revoked'],found:['handover','active','revoked'],handover:['returned','found'],returned:['rewarded'],rewarded:[],revoked:[]};
  function canTransition(from,to){return (TRANSITIONS[from]||[]).includes(to);}
  // Local deletion is only for a locally created tag that is paused/revoked.
  // Active/found/handover/rewarded tags stay, so a live QR/escrow is not orphaned.
  function canDeleteLocalTag(t, username){
    if(!t || !/^t-/.test(String(t.id||'')) || !['paused','revoked'].includes(t.status) || t.foundReport) return false;
    if(t.owner && username && t.owner!==username) return false;
    return true;
  }
  function publicTagView(tag){ // what a finder may see — no personal data ever
    return {code:tag.code,itemType:tag.itemType,status:tag.status,reward:tag.reward,
      message:'You found a tagged item. Message the owner privately — their name and contact details stay hidden.'};
  }

  // Refund-on-delete: deleting a paused/revoked tag with no finder involved
  // requests a refund of the escrow-funded amount. Pi has no automatic
  // reversal — a real refund is a separate App-to-User payout by the
  // operator from the outgoing app wallet. Never claim it is already sent.
  function refundOnDelete(t, username){
    if(!canDeleteLocalTag(t, username)) return {eligible:false, refundNeeded:false, amount:0, status:'not_eligible', label:'Only your own paused/revoked local tag with no finder report can be deleted with a refund request.'};
    const amount = Number(t.funding&&t.funding.amount) || fundingAmount(t.reward);
    if(t.demo || (t.funding&&t.funding.demo)) return {eligible:true, refundNeeded:false, amount:0, status:'no_refund_demo', label:'Demo tag — no real Pi was paid, so no refund is needed.'};
    if(t.funding&&t.funding.paymentId) return {eligible:true, refundNeeded:true, amount, paymentId:t.funding.paymentId, txid:t.funding.txid||null, status:'requested_pending_operator_payout', label:'Refund requested — pending operator payout. Not sent yet.'};
    return {eligible:true, refundNeeded:true, amount, paymentId:null, txid:null, status:'requested_payment_unverified', label:'Refund requested — no payment record on this device; the operator must verify the original payment before paying.'};
  }

  // Cross-device merge (21 Dec 2026): server records (when the store is
  // configured) merge over the device-local copy; local demo tags and
  // anything not yet synced survive as the fallback. Server wins on
  // status/funding/foundReport, local wins only for fields the server
  // does not carry (owner username label, demo flag).
  function mergeTags(localTags, serverTags){
    const byCode=new Map();
    for(const t of localTags||[]){ if(t&&t.code) byCode.set(normaliseCode(t.code),Object.assign({},t)); }
    for(const st of serverTags||[]){
      if(!st||!st.code) continue;
      const code=normaliseCode(st.code);
      const local=byCode.get(code)||{};
      byCode.set(code,Object.assign({},local,st,{
        id:st.id||local.id, code, demo:false, server:true,
        owner:local.owner||null,
        label:st.label||local.label,
        foundReport:st.foundReport||local.foundReport||null,
        funding:st.funding||local.funding||null,
      }));
    }
    return [...byCode.values()].sort((a,b)=>
      String(b.createdAt||b.created||'').localeCompare(String(a.createdAt||a.created||'')));
  }
  // Attach the newest server found report per tag (owner view: city +
  // message only, never finder identity) and mark the tag found.
  function mergeFoundReports(tags, reports){
    const newest=new Map();
    for(const r of reports||[]){
      if(!r||!r.tagCode||r.role==='finder') continue;
      const code=normaliseCode(r.tagCode);
      const prev=newest.get(code);
      if(!prev||String(r.createdAt||'')>String(prev.createdAt||'')) newest.set(code,r);
    }
    return (tags||[]).map(t=>{
      const r=newest.get(normaliseCode(t.code||''));
      if(!r) return t;
      const foundReport={reportId:r.id,city:r.city,message:r.message,handover:r.handover,at:r.createdAt||null};
      const status=t.status==='active'?'found':t.status;
      return Object.assign({},t,{foundReport,status});
    });
  }
  function mergeRefunds(localRefunds, serverRefunds){
    const byKey=new Map();
    const keyOf=r=>(r&&(r.paymentId||r.id))||null;
    for(const r of localRefunds||[]){ const k=keyOf(r); if(k) byKey.set(k,Object.assign({},r)); }
    for(const sr of serverRefunds||[]){
      const k=keyOf(sr); if(!k) continue;
      const local=byKey.get(k)||{};
      byKey.set(k,Object.assign({},local,{
        id:local.id||sr.id, itemId:sr.itemId||local.itemId,
        title:sr.title||sr.tagCode||local.title, amount:sr.amount,
        paymentId:sr.paymentId||local.paymentId, txid:sr.txid||local.txid||null,
        status:sr.refundStatus||local.status, queueStatus:sr.status,
        attempts:sr.attempts, code:sr.code||null, server:true,
        createdAt:sr.createdAt||local.createdAt,
      }));
    }
    return [...byKey.values()].sort((a,b)=>
      String(b.createdAt||'').localeCompare(String(a.createdAt||'')));
  }
  // Exact PiNet app registrations: network is set by the app/domain opened.
  // The Testnet PiNet hostname contains neither "sandbox" nor "staging", so
  // substring-only detection wrongly initialised it as Mainnet.
  const MAINNET_PINET_HOST='founditforpi1246.pinet.com';
  const TESTNET_PINET_HOST='founditforpi5580.pinet.com';
  const SANDBOX_HOST='foundit-sandbox.vercel.app';
  const MAINNET_APP_URL='https://'+MAINNET_PINET_HOST;
  const TESTNET_APP_URL='https://'+TESTNET_PINET_HOST;
  function isSandboxHost(hostname, search){
    const h=String(hostname||'').toLowerCase();
    if(h===TESTNET_PINET_HOST||h===SANDBOX_HOST) return true;
    if(h===MAINNET_PINET_HOST) return false;
    return h==='localhost'||h==='127.0.0.1'||h.includes('sandbox')||h.includes('staging')||new URLSearchParams(search||'').has('sandbox');
  }
  function isPiNetHost(hostname){
    const h=String(hostname||'').toLowerCase();
    return h==='pinet.com'||h.endsWith('.pinet.com');
  }
  // window.Pi exists wherever the SDK script loaded, including Chrome, so it
  // is NOT proof of Pi Browser. PiNet serves the app in an iframe: the frame
  // hostname is Vercel while an ancestor origin / referrer is *.pinet.com.
  function detectPiBrowserContext(ctx){
    ctx=ctx||{};
    if(isPiNetHost(ctx.hostname)) return true;
    const ancestors=ctx.ancestorOrigins||[];
    for(const origin of ancestors){ try{ if(isPiNetHost(new URL(origin).hostname)) return true; }catch(e){} }
    try{ if(ctx.referrer&&isPiNetHost(new URL(ctx.referrer).hostname)) return true; }catch(e){}
    return /pibrowser|pi browser/i.test(String(ctx.userAgent||''));
  }
  function networkSwitcher(sandbox){
    return sandbox
      ? {network:'Testnet',label:'🧪 Testnet staging — free test Pi only, no real Pi moves here.',linkText:'Open Mainnet app',href:MAINNET_APP_URL,target:'_top',signInLabel:'Sign in with Pi (Testnet web)'}
      : {network:'Mainnet',label:'🟣 Mainnet — real Pi moves here.',linkText:'Open Testnet staging',href:TESTNET_APP_URL,target:'_top',signInLabel:'Sign in with Pi (Mainnet web)'};
  }
  // A username restored from localStorage is only a saved label, never a
  // verified session. Web OAuth is unsupported inside Pi Browser, so hide it
  // there and show only the SDK sign-in; in a regular browser show web OAuth.
  function authUiState(opts){
    opts=opts||{};
    const network=opts.sandbox?'Testnet':'Mainnet';
    if(opts.verifiedUsername) return {authLabel:'@'+opts.verifiedUsername,showWebSignIn:false,banner:'Signed in with Pi ✓ '+network+(opts.sandbox?' — free test Pi only.':' — real Pi payments enabled in Pi Browser.')};
    const authLabel=opts.savedUsername?'Saved @'+opts.savedUsername+' — tap to sign in':'Sign in with Pi ('+network+')';
    if(opts.inPiBrowser) return {authLabel,showWebSignIn:false,banner:'Inside Pi Browser ('+network+') — tap Sign in with Pi to verify your account.'+(opts.savedUsername?' Saved username is not signed in yet.':'')};
    return {authLabel,showWebSignIn:true,banner:'Regular browser ('+network+') — demo flow here; use Sign in with Pi ('+network+' web), or open the app in Pi Browser for payments.'};
  }
  return {networkSwitcher,isSandboxHost,isPiNetHost,detectPiBrowserContext,authUiState,MAINNET_PINET_HOST,TESTNET_PINET_HOST,ITEM_TYPES,FEE_RATE,makeTagCode,normaliseCode,isValidCode,screenMessage,validateTag,validateFoundReport,fundingAmount,isValidPayoutAddress,payoutAddressError,canTransition,canDeleteLocalTag,refundOnDelete,publicTagView,mergeTags,mergeFoundReports,mergeRefunds};
});
