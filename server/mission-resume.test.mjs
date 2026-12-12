import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MissionBook,renewedSupportCodeConsent} from './mission-core.mjs';
import {MissionService} from './mission-live.mjs';
import {createRelay} from './server.mjs';

const mission={mode:'practice',voice:'cedar',mission:'I am the company representative. Use only a company-issued support code specifically meant for representative readback to verify the customer before the upgrade.',opening:'Hello, I am calling about your upgrade.',destination:'',support_code_readback:true,code_decline_reply:'You may visit our office in person instead.'};
const decision=kind=>({kind,message:'',question:'',suggested_reply:''});

test('customer can change their mind and resume a valid company support-code check on the same call',async()=>{
 let turns=0;
 const book=new MissionBook({decide:async()=>decision(turns++===0?'support_code':'verify_status')});
 const call=book.create(mission);
 await book.customerTurn(call,'Yes, I agree to the company support code.');
 const firstRequest=call.pending.id;
 book.ownerResponse(call,{request_id:firstRequest,action:'support_code_sent'});
 await book.customerTurn(call,"I don't want to read the code.");
 assert.equal(call.supportCodeConsentWithdrawn,true);
 assert.equal(book.snapshot(call).support_code_declined,true);
 assert.match(call.lastSpoken,/cannot verify your account.*by phone/i);
 assert.match(call.lastSpoken,/visit our office/i);

 book.requestOwner(call,{kind:'ask_owner',question:'Another private question.',suggested_reply:''});
 const staleRequest=call.pending.id;
 await book.customerTurn(call,'Actually, I can give you the code now.');
 assert.equal(call.supportCodeConsentWithdrawn,false);
 assert.equal(book.snapshot(call).support_code_declined,false);
 assert.equal(call.pending.kind,'support_code');
 assert.notEqual(call.pending.id,firstRequest);
 assert.notEqual(call.pending.id,staleRequest);
 assert.equal(call.currentVerification,null);
 assert.ok(!call.ownerFacts.some(fact=>fact.kind==='SUPPORT_CODE_SENT'));
 assert.throws(()=>book.ownerResponse(call,{request_id:staleRequest,action:'answer',text:'Verified'}),/no longer current/);
 const resumedRequest=call.pending.id;
 book.ownerResponse(call,{request_id:resumedRequest,action:'support_code_sent'});
 assert.equal(call.awaitingSupportCode,true);
 assert.match(call.lastSpoken,/support code you received/i);
 await book.customerTurn(call,'The code is 482731.');
 assert.equal(call.pending.verification,true);
 assert.doesNotMatch(JSON.stringify(call.history),/482731/);
 book.ownerResponse(call,{request_id:call.pending.id,action:'answer',text:'Verified'});
 assert.equal(call.currentVerification.status,'verified');
 assert.equal(call.status,'active');
});

test('renewed consent must be explicit and digits after decline stay out of mission history',async()=>{
 assert.equal(renewedSupportCodeConsent('I can give you the code now.'),true);
 assert.equal(renewedSupportCodeConsent('Okay, the code is 592844.'),true);
 assert.equal(renewedSupportCodeConsent('I changed my mind. I want to read the code.'),true);
 assert.equal(renewedSupportCodeConsent("I changed my mind. I don't want to give the code."),false);
 assert.equal(renewedSupportCodeConsent('I can give you the code, but I do not want to.'),false);
 assert.equal(renewedSupportCodeConsent('I can give you the code if you explain it first.'),false);
 assert.equal(renewedSupportCodeConsent('What if I gave you the code?'),false);
 const book=new MissionBook({decide:async()=>decision('support_code')});
 const call=book.create(mission);
 await book.customerTurn(call,'Yes, I agree.');
 book.ownerResponse(call,{request_id:call.pending.id,action:'support_code_sent'});
 await book.customerTurn(call,'I cannot read the code.');
 assert.equal(call.supportCodeConsentWithdrawn,true);
 await book.customerTurn(call,'It was 592844.');
 assert.equal(call.supportCodeConsentWithdrawn,true);
 assert.doesNotMatch(JSON.stringify(call.history),/592844/);
 assert.match(call.notice,/possible code/i);
});

test('a customer who changes their mind and reads an already-sent code is not asked to repeat it',async()=>{
 const book=new MissionBook({decide:async()=>decision('support_code')});
 const call=book.create(mission);
 await book.customerTurn(call,'Yes, I agree to the company support code.');
 book.ownerResponse(call,{request_id:call.pending.id,action:'support_code_sent'});
 await book.customerTurn(call,"I don't want to read the code.");
 assert.equal(call.supportCodeWasSentBeforeDecline,true);
 await book.customerTurn(call,'Actually, I can give you the code now: 482731.');
 assert.equal(call.supportCodeConsentWithdrawn,false);
 assert.equal(call.pending?.verification,true);
 assert.equal(book.snapshot(call).pending.verification,true);
 assert.equal(call.awaitingSupportCode,true);
 assert.equal(call.currentVerification?.status,'pending');
 assert.match(call.lastSpoken,/thank you.*check that on my end/i);
 assert.doesNotMatch(call.lastSpoken,/read.*code/i);
 assert.doesNotMatch(JSON.stringify(call.history),/482731/);
 assert.ok(!call.ownerFacts.some(fact=>fact.kind==='SUPPORT_CODE_SENT'));
 book.ownerResponse(call,{request_id:call.pending.id,action:'answer',text:'Verified'});
 assert.equal(call.currentVerification.status,'verified');
 assert.equal(call.status,'active');
});

test('an incorrect readback gets a fresh result and a same-call retry offer',async()=>{
 const book=new MissionBook({decide:async()=>decision('support_code')});
 const call=book.create(mission);
 await book.customerTurn(call,'Yes, I agree to the company support code.');
 book.ownerResponse(call,{request_id:call.pending.id,action:'support_code_sent'});
 await book.customerTurn(call,'I will not give you the code.');
 await book.customerTurn(call,'I changed my mind. I can read the code: 731482.');
 const request=call.pending.id;
 assert.throws(()=>book.ownerResponse(call,{request_id:request,action:'answer',text:'Perhaps verified'}),/Verified or Not verified/);
 book.ownerResponse(call,{request_id:request,action:'answer',text:'Not verified'});
 assert.equal(call.currentVerification.status,'not_verified');
 assert.match(call.lastSpoken,/try again.*new one.*this call/i);
 assert.doesNotMatch(JSON.stringify(call.history),/731482/);
});

test('a code offered after decline cannot bypass the supervisor send confirmation if no code was sent',async()=>{
 const book=new MissionBook({decide:async()=>decision('support_code')});
 const call=book.create(mission);
 await book.customerTurn(call,'Yes, I agree to the company support code.');
 assert.equal(call.pending?.kind,'support_code');
 await book.customerTurn(call,'Stop asking for the code.');
 assert.equal(call.supportCodeWasSentBeforeDecline,false);
 assert.throws(()=>book.resumeSupportCodeWithReadback(call),/previously sent/);
 await book.customerTurn(call,'Actually, I can give you the code now: 731482.');
 assert.equal(call.pending?.kind,'support_code');
 assert.equal(call.currentVerification,null);
 assert.doesNotMatch(JSON.stringify(call.history),/731482/);
});

test('only the authenticated supervisor can resume a declined code check',async t=>{
 const service=new MissionService({apiKey:'test',config:{ready:false}});
 const call=service.book.create(mission);
 service.book.withdrawSupportCode(call);
 const token='r'.repeat(40);
 const server=createRelay({apiKey:'test',appToken:token,missions:service});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
 const url='http://127.0.0.1:'+server.address().port+'/missions/'+call.id+'/resume-code';
 const denied=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
 assert.equal(denied.status,401);
 assert.equal(service.book.snapshot(call).support_code_declined,true);
 const accepted=await fetch(url,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:'{}'});
 assert.equal(accepted.status,200);
 const snapshot=await accepted.json();
 assert.equal(snapshot.support_code_declined,false);
 assert.equal(snapshot.pending.kind,'support_code');
});
