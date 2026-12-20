const test=require('node:test'); const assert=require('node:assert');
const L=require('../logic.js');
test('tag codes valid + normalised',()=>{
  assert.equal(L.isValidCode('FI-ABC234'),true);
  assert.equal(L.isValidCode(' fi-abc234 '),true);
  assert.equal(L.isValidCode('ABC234'),false);
  assert.match(L.makeTagCode(()=>0.5),/^FI-[A-Z0-9]{6}$/);
});
test('validate tag + privacy guard',()=>{
  assert.equal(L.validateTag({itemType:'Keys',label:'House keys',reward:2}).ok,true);
  assert.equal(L.validateTag({itemType:'Keys',label:'Call me 0803 123 4567',reward:2}).ok,false);
  assert.equal(L.validateTag({itemType:'Nope',label:'x',reward:0}).ok,false);
});
test('found report blocks ransom, requires city only',()=>{
  assert.equal(L.validateFoundReport({code:'FI-ABC234',city:'Lagos',message:'Found at airport desk, safe with staff'}).ok,true);
  assert.equal(L.validateFoundReport({code:'FI-ABC234',city:'Lagos',message:'Pay me more or else you never see it, send money first'}).ok,false);
  assert.equal(L.validateFoundReport({code:'bad',city:'',message:'hi'}).ok,false);
});
test('funding includes 5% fee',()=>{assert.equal(L.fundingAmount(3),3.15);});
test('lifecycle transitions',()=>{
  assert.equal(L.canTransition('active','found'),true);
  assert.equal(L.canTransition('active','rewarded'),false);
  assert.equal(L.canTransition('handover','returned'),true);
  assert.equal(L.canTransition('returned','rewarded'),true);
});
test('public view leaks no personal data',()=>{
  const v=L.publicTagView({code:'FI-ABC234',itemType:'Bag / luggage',status:'active',reward:3,label:'secret',ownerPhone:'0803',ownerEmail:'a@b.c'});
  assert.deepEqual(Object.keys(v).sort(),['code','itemType','message','reward','status']);
});
