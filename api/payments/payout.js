// Automatic App-to-User payout: create -> sign with outgoing wallet seed
// -> submit to Pi blockchain -> complete. See api/_a2u.js for the full
// flow, preflight blockers and idempotency rules. ADMIN_SECRET-guarded;
// requires idempotencyKey (reuse on retry, never double-pays).
const {makePayoutHandler}=require('../_a2u');
module.exports=makePayoutHandler({app:'FoundIt',itemField:'tagCode',kind:'reward_payout',memoLabel:'FoundIt reward'});
