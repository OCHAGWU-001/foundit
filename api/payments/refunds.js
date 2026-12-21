// Own refund queue records for cross-device merge (see api/_records.js).
// Also serves POST /api/payout-address via the vercel.json rewrite
// (?action=payout-address, see api/_manual.js): Vercel Hobby allows 12
// serverless functions per deployment and this app is at that cap, so the
// voluntary payout-address endpoint shares this function. The public URL
// and handler behaviour are unchanged.
const {makeOwnRefundsHandler}=require('../_records');
const {makePayoutAddressHandler}=require('../_manual');
const ownRefunds=makeOwnRefundsHandler();
const payoutAddress=makePayoutAddressHandler();
module.exports=(req,res)=>{
  const q=(req&&req.query)||{};
  const url=String((req&&req.url)||'');
  if(q.action==='payout-address'||url.includes('action=payout-address')||url.includes('/payout-address')){
    return payoutAddress(req,res);
  }
  return ownRefunds(req,res);
};
