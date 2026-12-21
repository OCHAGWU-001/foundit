// Voluntary public Pi payout address for manual payout (see api/_manual.js).
// Pi-authenticated; tied to the server-verified uid, private/admin only.
const {makePayoutAddressHandler}=require('./_manual');
module.exports=makePayoutAddressHandler();
