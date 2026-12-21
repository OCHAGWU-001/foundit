// Automatic refund-on-delete: verify + pay back immediately (see api/_refund.js).
const {makeRefundHandler}=require('../_refund');
module.exports=makeRefundHandler({app:'FoundIt',fundingKind:'reward_escrow',metadataField:'tagCode',itemField:'tagCode',payoutKind:'reward_payout',memoLabel:'FoundIt refund'});
