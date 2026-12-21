// Owner-confirmed handover -> queued finder reward payout (see api/_records.js).
const {makeConfirmHandoverHandler}=require('../_records');
module.exports=makeConfirmHandoverHandler();
