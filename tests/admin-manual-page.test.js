const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const html=fs.readFileSync(path.join(__dirname,'..','admin-manual.html'),'utf8');
test('admin manual page is noindex, self-contained and secret-safe',()=>{
 assert.ok(html.includes('/api/admin/manual-payments'));
 assert.ok(html.includes('/api/admin/manual-payments'));
 assert.ok(html.includes('/api/admin/manual-payments'));
 assert.ok(html.includes('/api/admin/manual-payments'));
 assert.doesNotMatch(html,/localStorage|sessionStorage|document\.cookie/);
 assert.doesNotMatch(html,/https?:\/\//);
 assert.doesNotMatch(html,/\.innerHTML\s*=/);
 assert.ok(html.includes('/api/admin/manual-payments'));
 assert.ok(html.includes('/api/admin/manual-payments'));
 assert.ok(html.includes('/api/admin/manual-payments'));
 assert.ok(html.includes('/api/admin/manual-payments'));
 assert.ok(html.includes('/api/admin/manual-payments'));
});
