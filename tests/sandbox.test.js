const test=require('node:test');const assert=require('node:assert');
const L=require('../logic.js');
test('production hostname stays Mainnet (sandbox false)',()=>{assert.strictEqual(L.isSandboxHost('foundit-eight-lake.vercel.app',''),false);});
test('sandbox/staging hostnames are Testnet',()=>{
  assert.strictEqual(L.isSandboxHost('foundit-eight-lake-sandbox.vercel.app',''),true);
  assert.strictEqual(L.isSandboxHost('app-git-staging-user.vercel.app',''),true);
});
test('localhost and ?sandbox are Testnet',()=>{
  assert.strictEqual(L.isSandboxHost('localhost',''),true);
  assert.strictEqual(L.isSandboxHost('foundit-eight-lake.vercel.app','?sandbox'),true);
  assert.strictEqual(L.isSandboxHost('foundit-eight-lake.vercel.app','?tag=FI-ABC234'),false);
});

test('network switcher links separate Mainnet/Testnet apps',()=>{
  const t=L.networkSwitcher(true);assert.strictEqual(t.network,'Testnet');assert.strictEqual(t.href,'https://founditforpi1246.pinet.com');assert.match(t.label,/free test Pi/);assert.match(t.signInLabel,/Testnet/);
  const m=L.networkSwitcher(false);assert.strictEqual(m.network,'Mainnet');assert.strictEqual(m.href,'https://founditforpi5580.pinet.com');assert.match(m.label,/real Pi/);assert.match(m.signInLabel,/Mainnet/);
});
