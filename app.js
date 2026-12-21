const L = window.FoundItLogic;
const $ = s => document.querySelector(s);
const seed = [
 {id:'demo-1',demo:true,code:'FI-DEMO42',itemType:'Backpack',label:'Blue travel backpack (demo)',reward:3,status:'active',created:'2026-12-20'},
 {id:'demo-2',demo:true,code:'FI-PET777',itemType:'Pet',label:'Dog collar tag (demo)',reward:5,status:'active',created:'2026-12-20'},
 {id:'demo-3',demo:true,code:'FI-KEY123',itemType:'Keys',label:'House keys (demo)',reward:2,status:'paused',created:'2026-12-20'}
];
let tags = JSON.parse(localStorage.getItem('fi_tags')||'null') || seed;
let refundRequests = JSON.parse(localStorage.getItem('fi_refund_requests')||'[]');
if(!Array.isArray(refundRequests)) refundRequests=[];
const saveRefunds=()=>localStorage.setItem('fi_refund_requests',JSON.stringify(refundRequests));
const REFUND_LABELS={requested_pending_operator_payout:'Refund approved — automatic payout pending outgoing wallet. Not sent yet.',refund_sent_automatic:'Refund sent automatically ✓',refund_paid_manual:'Refund paid manually ✓',requested_payment_unverified:'Refund requested — operator must verify the original payment first. Not sent yet.',no_refund_demo:'Demo — no real Pi paid, no refund needed.'};

// Refund requests must never hang the UI (Isaac, 21 Dec 2026: the
// "Approving…" button stuck forever). Every refund fetch and the Pi
// sign-in check before it time out after 20s; on timeout the refund
// stays pending (never marked sent) and the button is restored so the
// same idempotent retry can be tapped again safely.
const REFUND_TIMEOUT_MS=20000;
async function refundFetch(payload){
  const ctrl=(typeof AbortController!=='undefined')?new AbortController():null;
  const timer=ctrl?setTimeout(()=>ctrl.abort(),REFUND_TIMEOUT_MS):null;
  try{
    return await fetch('/api/payments/refund-request',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${accessToken}`},body:JSON.stringify(payload),signal:ctrl?ctrl.signal:undefined});
  } finally { if(timer) clearTimeout(timer); }
}
function refundNotice(msg){
  try{ if(typeof toast==='function') return toast(msg); }catch(e){}
  const el=document.querySelector('#reqMsg'); if(el) el.textContent=msg;
}
async function ensurePiAuthWithTimeout(){
  return Promise.race([ensurePiAuth(),new Promise((_,rej)=>setTimeout(()=>rej(Object.assign(new Error('Pi sign-in timed out'),{name:'TimeoutError'})),REFUND_TIMEOUT_MS))]);
}

// Refund approval button: retries the automatic refund payout for a pending
// refund (same idempotency key server-side, so it can never double-pay).
document.addEventListener('click',async e=>{
  const b=e.target.closest&&e.target.closest('[data-approve-refund]'); if(!b) return;
  const r=refundRequests.find(x=>x.id===b.dataset.approveRefund); if(!r||!r.paymentId) return;
  b.disabled=true; b.textContent='Approving…';
  try{
    if(!await ensurePiAuthWithTimeout()){ refundNotice('Pi sign-in is required — refund still pending, not sent yet.'); return; }
    const payoutAddress=voluntaryPayoutAddress();
    if(payoutAddress===false){ refundNotice(L.payoutAddressError(document.querySelector('#payoutAddressInput')?.value)); return; }
    const res=await refundFetch({itemId:r.itemId,paymentId:r.paymentId,amount:r.amount,...(payoutAddress?{payoutAddress}:{})});
    const data=await res.json().catch(()=>({}));
    if(data.refundStatus) r.status=data.refundStatus;
    if(data.txid) r.txid=data.txid;
    saveRefunds(); renderProfile();
    refundNotice(data.refundSent?(data.paidManual?'Refund paid manually ✓':'Refund sent automatically ✓'):(REFUND_LABELS[r.status]||data.note||'Refund still pending — not sent yet. Tap Approve automatic refund to retry safely; it cannot double-pay.'));
  }catch(err){
    if(r.status!=='refund_sent_automatic') r.status='requested_pending_operator_payout';
    saveRefunds();
    refundNotice(err&&(err.name==='AbortError'||err.name==='TimeoutError')
      ?'Refund check timed out — still pending, not sent yet. Tap Approve automatic refund to retry safely; it cannot double-pay.'
      :'Refund check failed — still pending, not sent yet. Tap Approve automatic refund to retry safely; it cannot double-pay.');
  }finally{
    if(b.isConnected){ b.disabled=false; b.textContent='Approve automatic refund'; }
  }
});

let user = JSON.parse(localStorage.getItem('fi_user')||'null');
const sandbox=L.isSandboxHost(location.hostname,location.search);
let inPiBrowser=L.detectPiBrowserContext({hostname:location.hostname,referrer:document.referrer,ancestorOrigins:Array.from(location.ancestorOrigins||[]),userAgent:navigator.userAgent});
let authVerified=false;
let accessToken = null;
const save=()=>localStorage.setItem('fi_tags',JSON.stringify(tags));
// Cross-device sync (21 Dec 2026): when signed in with Pi, tags, found
// reports and own refunds merge from the server store; the device-local
// copy (incl. labelled demo tags) is the fallback when storage is not
// configured yet or the network fails. Uids never reach the client.
async function apiFetch(path,opts){
  opts=opts||{};
  const ctrl=(typeof AbortController!=='undefined')?new AbortController():null;
  const timer=ctrl?setTimeout(()=>ctrl.abort(),10000):null;
  try{
    const res=await fetch(path,{method:opts.method||'GET',
      headers:{'Content-Type':'application/json',...(accessToken?{Authorization:`Bearer ${accessToken}`}:{})},
      body:opts.body?JSON.stringify(opts.body):undefined,
      signal:ctrl?ctrl.signal:undefined});
    const data=await res.json().catch(()=>({}));
    return {res,data};
  } finally { if(timer) clearTimeout(timer); }
}
let syncInFlight=null;
async function syncFromServer(){
  if(!accessToken) return false;
  if(syncInFlight) return syncInFlight;
  syncInFlight=(async()=>{
    try{
      // Bounded sequential re-sync (each is a Pi verify + Redis write on
      // the server); the rest progress on the next sync.
      const pendingSync=tags.filter(t=>!t.demo&&t.funding&&t.funding.paymentId&&(!t.server||t.funding.completionPending)).slice(0,25);
      for(const t of pendingSync){
        await syncTagToServer(t);
      }
      const [tagsRes,reportsRes,refundsRes]=await Promise.all([
        apiFetch('/api/tags'),apiFetch('/api/found-reports'),apiFetch('/api/payments/refunds')]);
      let changed=false;
      if(tagsRes.res.ok&&Array.isArray(tagsRes.data.tags)&&tagsRes.data.tags.length){
        tags=L.mergeTags(tags,tagsRes.data.tags); changed=true;
      }
      if(reportsRes.res.ok&&Array.isArray(reportsRes.data.reports)&&reportsRes.data.reports.length){
        tags=L.mergeFoundReports(tags,reportsRes.data.reports); changed=true;
      }
      if(refundsRes.res.ok&&Array.isArray(refundsRes.data.refunds)&&refundsRes.data.refunds.length){
        refundRequests=L.mergeRefunds(refundRequests,refundsRes.data.refunds);
        saveRefunds(); changed=true;
      }
      if(changed){ save(); render(); }
      return changed;
    }catch(e){ return false; }
  })().finally(()=>{syncInFlight=null;});
  return syncInFlight;
}
async function syncTagToServer(t){
  if(!accessToken||t.demo) return {stored:false};
  try{
    const {res,data}=await apiFetch('/api/tags',{method:'POST',body:{
      id:t.id,code:t.code,itemType:t.itemType,label:t.label,reward:t.reward,
      paymentId:t.funding&&t.funding.paymentId||null}});
    if(res.ok&&data.tag){ t.server=Boolean(data.stored); t.funded=Boolean(data.tag.funded); }
    return {stored:Boolean(res.ok&&data.stored),data};
  }catch(e){ return {stored:false}; }
}
async function syncTagStatus(t){
  if(!accessToken||!t.server) return;
  try{ await apiFetch('/api/tags',{method:'POST',body:{action:'update',code:t.code,status:t.status}}); }catch(e){}
}

function toast(msg){const t=$('#toast');t.textContent=msg;t.classList.add('show');setTimeout(()=>t.classList.remove('show'),3600);}
function esc(s){return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function tagUrl(code){return location.origin+location.pathname+'?tag='+encodeURIComponent(code)+'#found';}
function drawQr(el,text,size){
  el.innerHTML='';
  if(window.QRCode){ new QRCode(el,{text,width:size||160,height:size||160,correctLevel:QRCode.CorrectLevel.M}); }
  else { el.innerHTML='<div class="qrFallback">'+esc(text)+'<br><small>QR library offline — code entry still works</small></div>'; }
}
function render(){
  $('#tagGrid').innerHTML=tags.map(t=>`<article class="card">
    <div><span class="pill">${esc(t.itemType)}</span> ${t.demo?'<span class="pill demo">DEMO</span>':''} <span class="pill">${esc(t.status)}</span></div>
    <h3>${esc(t.label)}</h3><div class="meta">Code <strong>${esc(t.code)}</strong><br>Reward <strong>${t.reward} Pi</strong> (fixed, funded in advance)</div>
    <div class="qrBox" id="qr-${t.id}"></div>
    <div class="cardFoot"><button class="btn small" data-open="${t.id}">Manage</button>
    <button class="btn small ghost" data-print="${t.id}">Print tag</button></div></article>`).join('');
  $('#empty').hidden=tags.length>0;
  tags.forEach(t=>drawQr(document.getElementById('qr-'+t.id),tagUrl(t.code),140));
  document.querySelectorAll('[data-open]').forEach(b=>b.onclick=()=>openTag(b.dataset.open));
  document.querySelectorAll('[data-print]').forEach(b=>b.onclick=()=>printTag(b.dataset.print));
  renderProfile();
}
// Voluntary public payout address (manual payout while Pi outgoing
// approval is blocked): read from the profile field, validated locally,
// sent only to the authenticated server endpoint / refund request, and
// never persisted on this device or shown to anyone else.
function voluntaryPayoutAddress(){
  const el=document.querySelector('#payoutAddressInput');
  const v=el?el.value.trim():'';
  if(!v) return null;
  return L.isValidPayoutAddress(v)?v:false;
}
document.addEventListener('click',async e=>{
  const save=e.target.closest&&e.target.closest('[data-save-payout-address]');
  const clear=e.target.closest&&e.target.closest('[data-clear-payout-address]');
  if(!save&&!clear) return;
  const payoutAddress=clear?null:voluntaryPayoutAddress();
  if(payoutAddress===false) return toast(L.payoutAddressError(document.querySelector('#payoutAddressInput')?.value));
  if(!clear&&!payoutAddress) return toast('Enter your public Pi address (starts with G) first — never your seed phrase.');
  if(!await ensurePiAuthWithTimeout().catch(()=>false)) return toast('Sign in with Pi first so the address is tied to your account privately.');
  try{
    const {res,data}=await apiFetch('/api/payout-address',{method:'POST',
      body:clear?{action:'clear'}:{payoutAddress}});
    if(res.ok&&data.stored){
      const el=document.querySelector('#payoutAddressInput'); if(el)el.value='';
      toast(clear?'Payout address removed.':'Public payout address saved privately ✓ It is never shown publicly or to item owners.');
    } else toast(data.error||data.note||'Payout address was not stored. Please retry.');
  }catch(err){ toast('Payout address was not stored — please retry.'); }
});
function renderProfile(){
  const returned=tags.filter(t=>t.status==='rewarded').length;
  const refundsHtml=refundRequests.length?`<h3>My refund requests</h3>`+refundRequests.map(r=>`<p class="muted">Tag ${esc(r.title)} · ${r.amount} Pi · ${esc(REFUND_LABELS[r.status]||r.status)}${r.txid?` · tx ${esc(String(r.txid).slice(0,12))}…`:''}${r.status==='requested_pending_operator_payout'&&r.paymentId?` <button class="btn small" data-approve-refund="${esc(r.id)}">Approve automatic refund</button>`:''}</p>`).join(''):'';
  const payoutAddressHtml=`<h3>Manual payout address (optional)</h3><p class="muted">Voluntary: while automatic payouts are being approved, the operator can pay your finder reward/refund manually to your <strong>public</strong> Pi address. Stored privately, never shown publicly or to item owners. NEVER enter your seed phrase/passphrase.</p><label>Public Pi address<input id="payoutAddressInput" placeholder="G…" maxlength="56" autocomplete="off" autocapitalize="characters" spellcheck="false"></label><p><button class="btn small" data-save-payout-address>Save payout address privately</button> <button class="btn small ghost" data-clear-payout-address>Remove</button></p>`;
 $('#profileBox').innerHTML=(user?`<p><strong>@${esc(user.username)}</strong>${authVerified?' · signed in with Pi':' · saved username — not signed in yet'}</p><p class="muted">${tags.length} tags · ${returned} items returned & rewarded. Trust grows with every honest handover.</p>`
  :`<p class="muted">Sign in with Pi inside Pi Browser to own tags and claim rewards. Finders sign in with Pi so their reward can be paid to them — owners still see only city + message. We will NEVER ask your passphrase, OTP or password.</p>`)+refundsHtml+payoutAddressHtml;
}
function printTag(id){
  const t=tags.find(x=>x.id===id); if(!t)return;
  const w=window.open('','_blank');
  w.document.write(`<html><head><title>FoundIt tag ${esc(t.code)}</title></head><body style="font-family:sans-serif;text-align:center;padding:30px">
  <h2>◎ FoundIt for Pi</h2><p>Found this ${esc(t.itemType.toLowerCase())}? Scan to contact the owner privately.<br>Reward in Pi. No personal data on this tag.</p>
  <div id="q" style="display:inline-block"></div><h3>${esc(t.code)}</h3><p>${esc(tagUrl(t.code))}</p>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"><\/script>
  <script>new QRCode(document.getElementById('q'),{text:${JSON.stringify(tagUrl(t.code))},width:220,height:220});setTimeout(()=>window.print(),600);<\/script></body></html>`);
  w.document.close();
}
function openTag(id){
  const t=tags.find(x=>x.id===id); if(!t)return;
  const pub=L.publicTagView(t);
  $('#detailBody').innerHTML=`<span class="pill">${esc(t.itemType)}</span> ${t.demo?'<span class="pill demo">DEMO</span>':''}
  <h2>${esc(t.label)}</h2>
  <p class="meta">Code <strong>${esc(t.code)}</strong> · Status <strong>${esc(t.status)}</strong><br>Reward <strong>${t.reward} Pi</strong> fixed & funded in advance</p>
  <div class="proof">What finder sees: “${esc(pub.message)}”<br>Item: ${esc(pub.itemType)} · Reward ${pub.reward} Pi — nothing personal.</div>
  ${t.foundReport?`<p class="proof">📍 Found report: ${esc(t.foundReport.city)} — “${esc(t.foundReport.message)}”<br>Handover: ${esc(t.foundReport.handover)}</p>`:''}
  <div id="detailActions" style="display:grid;gap:10px;margin-top:14px"></div>`;
  const a=$('#detailActions');
  const btn=(label,fn,primary)=>{const b=document.createElement('button');b.className='btn wide'+(primary?' primary':'');b.textContent=label;b.onclick=fn;a.appendChild(b);};
  if(t.status==='active') btn('Pause tag',()=>{t.status='paused';save();render();openTag(id);syncTagStatus(t);toast('Tag paused');});
  if(t.status==='paused') btn('Reactivate tag',()=>{t.status='active';save();render();openTag(id);syncTagStatus(t);toast('Tag active ✓');},true);
  if(t.status==='found') btn('Arrange safe handover',()=>{t.status='handover';save();render();openTag(id);syncTagStatus(t);toast('Handover arranged — public place only');},true);
  if(t.status==='handover'||t.status==='returned') btn('Confirm item returned & release reward',async()=>{
    if(!inPiBrowser){ t.status='rewarded'; save(); render(); openTag(id); toast('Returned! Finder rewarded in Pi 🎉 (demo simulated outside Pi Browser)'); return; }
    if(!await ensurePiAuthWithTimeout().catch(()=>false)){ toast('Pi sign-in is required to release the finder reward.'); return; }
    const data=await confirmHandover(t);
    if(data&&data.payoutSent){ t.status='rewarded'; toast(data.paidManual?'Returned ✓ Finder reward paid manually 🎉':'Returned ✓ Finder reward sent in Pi 🎉'); }
    else if(data&&data.status==='pending_blocked'){ t.status='returned'; toast('Returned ✓ Finder reward queued — pending: '+(data.code||'outgoing wallet not ready')+'. Confirm again to retry; it cannot double-pay.'); }
    else { toast('Reward release could not be confirmed — nothing was paid. Please retry.'); }
    save(); render(); openTag(id); syncFromServer();
  },true);
  if(!['rewarded','revoked'].includes(t.status)) btn('Revoke tag',()=>{t.status='revoked';save();render();openTag(id);syncTagStatus(t);toast('Tag revoked');});
  if(L.canDeleteLocalTag(t,user?.username)) btn('Delete local tag',async ()=>{
    const refund=L.refundOnDelete(t,user?.username);
    if(!refund.eligible) return toast(refund.label);
    const ask=refund.refundNeeded
      ? `Delete tag ${t.code} and request a refund of ${refund.amount} Pi? Its QR will no longer be managed here. The refund is approved and sent automatically from the app outgoing wallet after checking your original payment; if that wallet is not ready yet, it stays pending and the Approve automatic refund button retries it. Pi network fees already paid cannot be returned.`
      : `Delete tag ${t.code} from this device? Its QR will no longer be managed here. ${refund.label}`;
    if(!confirm(ask)) return;
    let status=refund.status;
    if(refund.refundNeeded && refund.paymentId && inPiBrowser){
      let refundAuth=false; try{ refundAuth=await ensurePiAuthWithTimeout(); }catch(e){ refundAuth=false; } if(!refundAuth) return toast('Pi sign-in is required to request this refund. Tag not deleted.');
      try{
        const payoutAddress=voluntaryPayoutAddress();
        if(payoutAddress===false) return toast(L.payoutAddressError(document.querySelector('#payoutAddressInput')?.value));
        const res=await refundFetch({itemId:t.code,paymentId:refund.paymentId,amount:refund.amount,...(payoutAddress?{payoutAddress}:{})});
        if(res.ok){ const data=await res.json(); status=data.refundStatus||status; if(data.txid)refund.txid=data.txid; }
        else if([400,401,403].includes(res.status)){ const data=await res.json().catch(()=>({})); return toast('Refund request rejected: '+(data.error||res.status)+'. Tag not deleted.'); }
        else status='requested_payment_unverified';
      }catch(e){ status='requested_pending_operator_payout'; }
    }
    if(t.server&&accessToken){
      try{
        const del=await apiFetch('/api/tags',{method:'POST',body:{action:'delete',code:t.code}});
        if(del.res.status===409) return toast('Server tag cannot be deleted yet: '+(del.data.error||'finder report exists')+'. Tag kept.');
      }catch(e){ /* local delete + refund queue still proceed; sync may restore */ }
    }
    if(refund.refundNeeded && !refundRequests.some(r=>r.itemId===t.id||(refund.paymentId&&r.paymentId===refund.paymentId))){
      refundRequests.unshift({id:'refund-'+Date.now(),itemId:t.id,title:t.code,amount:refund.amount,paymentId:refund.paymentId,txid:refund.txid,status,createdAt:new Date().toISOString()});
      saveRefunds();
    }
    tags=tags.filter(x=>x.id!==id); save(); render(); $('#detailDialog').close();
    toast(refund.refundNeeded?`Tag deleted. ${REFUND_LABELS[status]||status}`:'Tag deleted from this device.');
  });
  else if(/^t-/.test(t.id) && ['active','found','handover'].includes(t.status)){const note=document.createElement('p');note.className='muted';note.textContent='To delete this local tag, pause or revoke it first.';a.appendChild(note);}
  $('#detailDialog').showModal();
}
$('#closeDetail').onclick=()=>$('#detailDialog').close();

// Finder flow: signed-in finders report to the server, which captures
// their Pi uid privately for the reward (owner sees city + message only).
// Outside Pi Browser (demo) or when server storage is not configured yet,
// the report falls back to this device's local tags and says so honestly.
$('#foundForm').addEventListener('submit',async e=>{
  e.preventDefault();
  const r=Object.fromEntries(new FormData(e.target).entries());
  r.code=L.normaliseCode(r.code);
  if(r.payoutAddress&&!String(r.payoutAddress).trim()) delete r.payoutAddress;
  if(r.payoutAddress){
    r.payoutAddress=String(r.payoutAddress).trim();
    const addressError=L.payoutAddressError(r.payoutAddress);
    if(addressError){$('#foundMsg').textContent=addressError;return;}
  }
  const v=L.validateFoundReport(r);
  if(!v.ok){$('#foundMsg').textContent=v.errors.join(' ');return;}
  const t=tags.find(x=>x.code===r.code);
  if(t && t.status==='revoked'){$('#foundMsg').textContent='This tag was revoked by its owner. Please hand the item to police / lost-property office.';return;}
  if(t && t.status==='paused'){$('#foundMsg').textContent='This tag is paused. Please hand the item to police / lost-property office.';return;}
  if(inPiBrowser){
    if(!await ensurePiAuthWithTimeout().catch(()=>false)){
      $('#foundMsg').textContent='Sign in with Pi first — that is how your reward is paid to you. The owner never sees your name or contact details.';
      return;
    }
    try{
      const {res,data}=await apiFetch('/api/found-reports',{method:'POST',body:r});
      if(res.ok&&data.stored){
        $('#foundMsg').textContent='';
        $('#foundResult').innerHTML=`<div class="proof" style="margin-top:14px">✅ Private message sent to the owner of <strong>${esc(r.code)}</strong>. They see only your city (${esc(r.city)}) and message — never your exact location, name or contact details. Your Pi reward is queued to your signed-in account after safe handover and owner confirmation.</div>`;
        toast('Owner contacted privately ✓ Hero move.');
        e.target.reset(); syncFromServer(); return;
      }
      if(res.status===404||res.status===409||res.status===400){
        $('#foundMsg').textContent=data.error||'This report could not be sent.';
        return;
      }
      // store_not_configured / server unavailable: fall through to local fallback
    }catch(err){ /* fall through to local fallback */ }
  }
  if(t){ t.foundReport={city:r.city,message:r.message,handover:r.handover,at:new Date().toISOString()}; if(t.status==='active')t.status='found'; save(); render(); }
  $('#foundMsg').textContent='';
  $('#foundResult').innerHTML=`<div class="proof" style="margin-top:14px">✅ ${t?'Private message saved for the owner of':'Demo report noted for'} <strong>${esc(r.code)}</strong> on this device. They see only your city (${esc(r.city)}) and message — never your exact location or contact details. Keep the item safe, meet only at a public desk, and claim your Pi reward after handover by signing in with Pi.${t?'':' (Demo/local fallback: this code is not registered on this device — in Pi Browser the report relays to the registered owner.)'}</div>`;
  toast('Owner contacted privately ✓ Hero move.');
  e.target.reset();
});

// Pi SDK — real calls, graceful demo outside Pi Browser
function updateAuthUi(){
  const ui=L.authUiState({savedUsername:user&&user.username,verifiedUsername:authVerified&&user&&user.username,inPiBrowser,sandbox});
  const ab=document.querySelector('#authBtn'); if(ab)ab.textContent=ui.authLabel;
  const wb=document.querySelector('#piSignInBtn'); if(wb){wb.hidden=!ui.showWebSignIn;wb.style.display=ui.showWebSignIn?'':'none';}
  const banner=document.querySelector('#modeBanner'); if(banner)banner.textContent=ui.banner;
  return ui;
}
{const sw=L.networkSwitcher(sandbox);if(sandbox&&!document.title.startsWith('[TESTNET]'))document.title='[TESTNET] '+document.title;const b=document.createElement('div');b.className='networkBanner';b.style.cssText='background:'+(sandbox?'#7c3aed':'#4c1d95')+';color:#fff;text-align:center;padding:8px;font-weight:700';b.append(document.createTextNode(sw.label+' '));const a=document.createElement('a');a.href=sw.href;a.target=sw.target;a.rel='noopener';a.textContent=sw.linkText;a.style.cssText='color:#fff;text-decoration:underline';a.onclick=e=>{try{if(window.top&&window.top!==window){e.preventDefault();window.top.location.href=sw.href;}}catch(err){}};b.append(a);document.body.prepend(b);const sb=document.querySelector('#piSignInBtn');if(sb){sb.textContent=sw.signInLabel;sb.title='Sign in with your Pi account on '+sw.network+' (web, outside Pi Browser). Same Pi username; network is set by this separate app.';}updateAuthUi();}
async function detectPiBrowser(){
  if(inPiBrowser){updateAuthUi();return true;}
  if(!window.Pi||!await initPi()){updateAuthUi();return false;}
  try{
    const checks=[];
    if(Pi.getPiHostAppInfo)checks.push(Pi.getPiHostAppInfo().then(info=>/pi/i.test(String(info&&info.hostApp||''))));
    if(Pi.nativeFeaturesList)checks.push(Pi.nativeFeaturesList().then(features=>Array.isArray(features)&&features.length>0));
    if(checks.length)inPiBrowser=await Promise.race([Promise.allSettled(checks).then(rs=>rs.some(r=>r.status==='fulfilled'&&r.value)),new Promise(r=>setTimeout(()=>r(false),1500))]);
  }catch(e){}
  updateAuthUi();return inPiBrowser;
}
let piInitPromise=null;
function initPi(){
  if(!window.Pi) return Promise.resolve(false);
  if(!piInitPromise) piInitPromise=Pi.init({version:'2.0',sandbox}).then(()=>true).catch(e=>{console.warn('Pi.init',e);piInitPromise=null;return false;});
  return piInitPromise;
}
async function onIncompletePayment(payment){
  if(payment?.transaction?.txid){ await paymentPost('/api/payments/complete',{paymentId:payment.identifier,txid:payment.transaction.txid}).catch(()=>{}); }
}
let authInFlight=null;
async function ensurePiAuth(){
  if(authInFlight) return authInFlight;
  authInFlight=ensurePiAuthOnce().finally(()=>{authInFlight=null;});
  return authInFlight;
}
async function ensurePiAuthOnce(){
  if(!window.Pi||(!inPiBrowser&&!await detectPiBrowser())) return false;
  if(accessToken) return true;
  // A restored username is not an auth session: accessToken is memory-only,
  // so authenticate again before any payment after a reload.
  if(!await initPi()) return false;
  try{
    const auth=await Pi.authenticate(['username','payments'],onIncompletePayment);
    if(!auth?.accessToken) return false;
    accessToken=auth.accessToken;
    const res=await fetch('/api/verify',{method:'POST',headers:{Authorization:`Bearer ${accessToken}`}});
    const data=res.ok?await res.json():null;
    user={username:data?.username||auth.user.username}; // uid stays server-side, never stored/sent by client
    localStorage.setItem('fi_user',JSON.stringify(user));
    authVerified=true; updateAuthUi();
    renderProfile(); syncFromServer();
    return true;
  }catch(e){ accessToken=null; authVerified=false; updateAuthUi(); console.warn('Pi authenticate',e); return false; }
}
async function signIn(){
  if(!inPiBrowser&&!await detectPiBrowser()) return toast('Open inside Pi Browser for SDK sign-in, or use the web sign-in button here.');
  if(await ensurePiAuth()) toast('Welcome, Pioneer @'+user.username);
  else toast('Pi sign-in failed. Please try again in Pi Browser.');
}
$('#authBtn').onclick=signIn;
// Payment smoothness: Pi SDK retries approval/completion callbacks roughly
// every 10s on failure, so server calls must be retry-safe and a transient
// failure must never settle the funding promise while the Pi overlay is
// still open (the user could still pay and lose the item).
let paymentInFlight=false;
async function paymentPost(path,body){
  const retryable=[408,425,429,500,502,503,504];
  let lastErr=null;
  for(let attempt=0;attempt<3;attempt++){
    try{
      const ctrl=typeof AbortController!=='undefined'?new AbortController():null;
      const timer=ctrl?setTimeout(()=>ctrl.abort(),10000):null;
      let res;
      try{
        res=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json',...(accessToken?{Authorization:`Bearer ${accessToken}`}:{})},body:JSON.stringify(body),signal:ctrl?ctrl.signal:undefined});
      }finally{ if(timer)clearTimeout(timer); }
      if(res.ok) return res;
      const err=new Error('Server approval/completion failed ('+res.status+')'); err.status=res.status;
      if(!retryable.includes(res.status)) throw err;
      lastErr=err;
    }catch(e){
      if(e&&e.status&&!retryable.includes(e.status)) throw e;
      lastErr=e;
    }
    if(attempt<2) await new Promise(r=>setTimeout(r,attempt?1500:600));
  }
  throw lastErr||new Error('Payment server call failed');
}
async function fundReward(t){
  const amount=L.fundingAmount(t.reward);
  if(!inPiBrowser){ toast(`Demo funding simulated: ${amount} Pi (reward + 5% fee). Real funding in Pi Browser.`); return {ok:true,demo:true,amount}; }
  if(paymentInFlight){ toast('A Pi payment is already in progress — finish or cancel it first.'); return {ok:false}; }
  if(!await ensurePiAuth()){ toast('Pi sign-in is required to fund this reward. Tag not created.'); return {ok:false}; }
  paymentInFlight=true;
  return new Promise((resolve)=>{
    let settled=false, txidSeen=null;
    const settle=(val)=>{ if(settled) return; settled=true; paymentInFlight=false; resolve(val); };
    const paidPending=(pid,txid)=>settle({ok:true,paymentId:pid,txid,amount,network:sandbox?'testnet':'mainnet',completionPending:true});
    try{
      Pi.createPayment({amount,memo:`FoundIt reward funding ${t.code}`.slice(0,120),metadata:{tagCode:t.code,kind:'reward_escrow'}},{
        onReadyForServerApproval: async pid=>{
          // Never settle here: SDK retries this callback ~every 10s and the
          // user may still complete payment in the Pi overlay.
          try{ await paymentPost('/api/payments/approve',{paymentId:pid}); }
          catch(e){ console.error('approval pending',e); }
        },
        onReadyForServerCompletion: async (pid,txid)=>{
          txidSeen=txid;
          try{
            await paymentPost('/api/payments/complete',{paymentId:pid,txid});
            settle({ok:true,paymentId:pid,txid,amount,network:sandbox?'testnet':'mainnet'});
          }catch(e){
            // Pi already moved on-chain: keep the item, completion is
            // finished later via onIncompletePayment on next sign-in.
            console.error('completion pending',e);
            toast('Pi paid ✓ Confirmation still syncing — your item is saved.');
            paidPending(pid,txid);
          }
        },
        onCancel:(pid)=>{ if(txidSeen) return paidPending(pid,txidSeen); toast('Payment cancelled — tag not funded.'); settle({ok:false}); },
        onError:(e,payment)=>{
          console.error(e);
          const txid=payment&&payment.transaction&&payment.transaction.txid;
          if(txid) return paidPending(payment.identifier,txid);
          toast('Payment error — nothing was charged. Please try again.'); settle({ok:false});
        }
      });
    }catch(e){ console.error(e); toast('Payment could not start — nothing was charged.'); settle({ok:false}); }
  });
}
// Owner-confirmed handover: the server verifies the owner, pays the
// captured finder uid from the queue, and reports sent vs pending_blocked.
// The client never sees or sends any uid.
async function confirmHandover(t){
  try{
    const {res,data}=await apiFetch('/api/handover/confirm',{method:'POST',
      body:{tagCode:t.code,reportId:t.foundReport&&t.foundReport.reportId||null}});
    if(res.ok||res.status===202) return data;
    return {payoutSent:false,status:'error',code:data.code||('http_'+res.status),error:data.error};
  }catch(e){ return null; }
}
const form=$('#tagForm');
$('#itemTypeInput').innerHTML=L.ITEM_TYPES.map(v=>`<option>${esc(v)}</option>`).join('');
function fundingNote(){const r=Number(form.reward.value||0);$('#fundingNote').textContent=r?`Funding total: ${L.fundingAmount(r)} Pi (${r} Pi reward + 5% fee). Funded in advance; released only on owner-confirmed return. Pi-only.`:'';}
form.reward.addEventListener('input',fundingNote);
form.addEventListener('submit',async e=>{
  e.preventDefault();
  const btn=form.querySelector('[type="submit"]'); if(btn&&btn.disabled) return;
  if(btn){btn.disabled=true;btn.textContent='Processing…';}
  try{
  const t=Object.fromEntries(new FormData(form).entries()); t.reward=Number(t.reward);
  const v=L.validateTag(t);
  if(!v.ok){$('#formMsg').textContent=v.errors.join(' ');return;}
  t.id='t-'+Date.now(); t.code=L.makeTagCode(); t.status='active'; t.demo=!inPiBrowser; t.created=new Date().toISOString().slice(0,10);
  const funding=await fundReward(t);
  if(!funding.ok){$('#formMsg').textContent='Funding not completed — tag not created.';return;}
  t.funding=funding;
  t.demo=!inPiBrowser; t.owner=user?.username||null;
  let syncNote='';
  if(inPiBrowser&&accessToken){
    const synced=await syncTagToServer(t);
    syncNote=synced.stored?' Synced — finders on any device can now report it.'
      :' Saved on this device; cross-device sync is pending (server storage not configured yet).';
  }
  tags.unshift(t); save(); render(); form.reset(); fundingNote();
  $('#formMsg').textContent=`Tag ${t.code} created 🎉 Print the QR below and attach it.`+syncNote;
  toast('Tag created ◎ Print & attach');
  document.querySelector('#mytags').scrollIntoView({behavior:'smooth'});
  }finally{ if(btn){btn.disabled=false;btn.textContent='Create tag & fund reward with Pi';} }
});
// Deep link from scanned QR: ?tag=FI-XXXXXX
const pre=new URLSearchParams(location.search).get('tag');
if(pre){
  document.querySelector('#foundForm [name=code]').value=L.normaliseCode(pre);
  // Cross-device finder: show the public tag view (item + reward only).
  apiFetch('/api/tags?code='+encodeURIComponent(L.normaliseCode(pre))).then(({res,data})=>{
    if(res.ok&&data.tag){
      $('#foundResult').innerHTML=`<div class="proof" style="margin-top:14px">◎ Tag <strong>${esc(data.tag.code)}</strong> · ${esc(data.tag.itemType)} · reward <strong>${data.tag.reward} Pi</strong>. ${esc(data.tag.message)}</div>`;
    }
  }).catch(()=>{});
}
drawQr($('#heroQr'),tagUrl('FI-DEMO42'),150);
updateAuthUi();
render(); fundingNote(); detectPiBrowser();
