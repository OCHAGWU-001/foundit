// ADMIN_SECRET manual-pay queue + manual_sent marking (see api/_manual.js).
// GET lists pending/blocked payouts with the recipient's voluntary public
// address; POST marks one paid manually from the receiving (WRP) wallet.
const {makeManualPaymentsHandler}=require('../_manual');
module.exports=makeManualPaymentsHandler({app:'FoundIt'});
