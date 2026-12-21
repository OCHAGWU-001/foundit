// Admin status snapshot (ADMIN_SECRET only, no secrets returned). See api/_admin.js.
const {makeAdminStatusHandler}=require('../_admin');
module.exports=makeAdminStatusHandler({app:'FoundIt'});
