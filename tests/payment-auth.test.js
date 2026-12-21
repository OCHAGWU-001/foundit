const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const app=fs.readFileSync(path.join(__dirname,'..','app.js'),'utf8');

test('funding re-authenticates when Pi is present but token is missing',()=>{
  assert.match(app,/async function ensurePiAuth\(\)/);
  assert.match(app,/Pi\.authenticate\(\['username','payments'\]/);
  assert.match(app,/if\(accessToken\) return true;/);
});

test('demo simulation is only for outside Pi Browser',()=>{
  assert.doesNotMatch(app,/!window\.Pi\|\|!accessToken/);
  assert.match(app,/if\(!window\.Pi\)\{[^}]*Demo/);
});

test('auth failure blocks funding instead of posting simulated',()=>{
  assert.match(app,/if\(!await ensurePiAuth\(\)\)\{[^}]*return \{ok:false\};/);
});

test('server approval failure is checked before payment can proceed',()=>{
  assert.match(app,/\/api\/payments\/approve/);
  assert.match(app,/if\(!res\.ok\) throw new Error\('Server approval failed/);
});
