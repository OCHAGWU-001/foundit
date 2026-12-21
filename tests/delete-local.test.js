const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path');
const L=require('../logic.js');
const app=fs.readFileSync(path.join(__dirname,'..','app.js'),'utf8');
test('only paused or revoked local tag can be deleted',()=>{
 assert.equal(L.canDeleteLocalTag({id:'t-1',status:'paused',owner:'9JA360'},'9JA360'),true);
 assert.equal(L.canDeleteLocalTag({id:'t-1',status:'revoked'},'9JA360'),true);
 assert.equal(L.canDeleteLocalTag({id:'t-1',status:'active',owner:'9JA360'},'9JA360'),false);
 assert.equal(L.canDeleteLocalTag({id:'demo-1',status:'paused'},'9JA360'),false);
 assert.equal(L.canDeleteLocalTag({id:'t-1',status:'paused',owner:'other'},'9JA360'),false);
});
test('delete control confirms refund request, not instant',()=>{assert.match(app,/Delete local tag/);assert.match(app,/request a refund/);assert.match(app,/sent automatically/);assert.match(app,/Approve automatic refund/);assert.match(app,/tags=tags\.filter/);});
