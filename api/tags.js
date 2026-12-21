// Cross-device tags: GET own/public, POST create/update/delete (see api/_records.js).
const {makeTagsHandler}=require('./_records');
module.exports=makeTagsHandler();
