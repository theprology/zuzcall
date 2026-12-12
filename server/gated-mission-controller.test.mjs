import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MissionBook} from './mission-core.mjs';
import {GatedMissionController} from './gated-mission-controller.mjs';

const payload={mode:'phone',voice:'cedar',mission:'John from Smith Repairs. Help the customer with a repair request.',opening:'Hello, John here from Smith Repairs.',destination:'+14155550123',support_code_readback:true};
const reply=message=>({kind:'reply',message,question:'',suggested_reply:''});
const privateRequest=kind=>({kind,message:'',question:'The price is missing. What should I tell them?',suggested_reply:''});
function harness(decide,gateOptions={}){
 const spoken=[],failures=[],clears=[];
 const book=new MissionBook({decide});const call=book.create(payload);
 const gate={closed:false,streamId:'stream',socket:{readyState:1},markAnswered(){this.answered=true;},
  clearPlayback(){clears.push(true);if(gateOptions.clearThrows)throw new Error('stream_closed');},
  async speakApproved(text,voice,brief,options){
   if(gateOptions.speak)await gateOptions.speak(text,options);
   if(options.shouldRelease()&& !options.signal.aborted)spoken.push({text,voice,brief});
   else throw new Error('speech_superseded');
  },
  async fail(reason){this.closed=true;failures.push(reason);},end(){this.closed=true;}};
 return {book,call,gate,spoken,failures,clears,controller:new GatedMissionController({book,call,gate})};
}

test('gated mission speaks the authored introduction only after answer and preserves the chosen voice',async()=>{
 const {controller,spoken,call}=harness(async()=>reply('I can help with the repair.'));
 assert.deepEqual(spoken,[]);
 await controller.answered();
 assert.deepEqual(spoken.map(item=>item.text),[payload.opening]);
 assert.equal(spoken[0].voice,'cedar');
 await controller.customerUtterance('Can you help with my repair?');
 assert.equal(spoken.at(-1).text,'I can help with the repair.');
 assert.equal(call.status,'active');
});

test('private owner question never enters approved audio and only a confirmed answer is spoken',async()=>{
 const {controller,spoken,call}=harness(async()=>privateRequest('ask_owner'));
 await controller.answered();
 await controller.customerUtterance('How much does it cost?');
 assert.equal(call.pending.kind,'question');
 assert.doesNotMatch(JSON.stringify(spoken),/price is missing/i);
 assert.match(spoken.at(-1).text,/hold/i);
 await controller.ownerResponse({request_id:call.pending.id,action:'answer',text:'The repair costs $120.'});
 assert.equal(spoken.at(-1).text,'The repair costs $120.');
 assert.equal(call.pending,null);
});

test('a long supervisor reply uses short speech chunks before the mission records the full answer',async()=>{
 const {controller,spoken,call}=harness(async()=>privateRequest('ask_owner'));
 await controller.answered();
 await controller.customerUtterance('Please explain the repair process.');
 const answer=Array.from({length:24},(_,i)=>`Step ${i+1} is reviewed with the customer before any work begins.`).join(' ');
 await controller.ownerResponse({request_id:call.pending.id,action:'answer',text:answer});
 const chunks=spoken.slice(2).map(item=>item.text);
 assert.ok(chunks.length>5);
 assert.ok(chunks.every(chunk=>chunk.length<=240));
 assert.equal(chunks.join(' '),answer);
 assert.equal(call.lastSpoken,answer);
});

test('support readback is neither transcribed nor stored; supervisor confirms the result privately',async()=>{
 let turns=0;
 const {controller,call,spoken}=harness(async()=>turns++===0?privateRequest('support_code'):reply('Let us continue with your repair.'));
 await controller.answered();
 await controller.customerUtterance('Yes, I agree to the company support code.');
 assert.equal(call.pending.kind,'support_code');
 await controller.customerUtterance('My code is 482731.');
 assert.doesNotMatch(JSON.stringify(call.history),/482731/);
 controller.customerReadback();
 assert.equal(call.pending.kind,'support_code');
 await controller.ownerResponse({request_id:call.pending.id,action:'support_code_sent'});
 assert.match(spoken.at(-1).text,/read back.*support code/i);
 assert.equal(call.awaitingSupportCode,true);
 assert.equal(call.pending,null);
 await controller.customerUtterance('The code is 650284.');
 assert.doesNotMatch(JSON.stringify(call.history),/482731|650284/);
 assert.equal(call.pending,null);
 controller.customerReadback();
 assert.equal(call.pending.verification,true);
 controller.customerReadback();
 assert.equal(call.pending.verification,true);
 await controller.ownerResponse({request_id:call.pending.id,action:'answer',text:'Verified'});
 assert.equal(call.awaitingSupportCode,false);
 assert.equal(call.currentVerification.status,'verified');
 await controller.customerUtterance('Can we continue?');
 assert.equal(spoken.at(-1).text,'Let us continue with your repair.');
});

test('supervisor can stop a code check before send or during readback',async()=>{
 const {controller,call,spoken}=harness(async()=>privateRequest('support_code'));
 await controller.answered();
 await controller.customerUtterance('Yes, I agree.');
 const old=call.pending.id;
 await controller.customerDeclinedCode();
 assert.equal(call.pending,null);
 assert.equal(call.status,'active');
 assert.equal(call.supportCodeConsentWithdrawn,true);
 assert.match(spoken.at(-1).text,/cannot verify your account.*by phone/i);
 await assert.rejects(controller.ownerResponse({request_id:old,action:'support_code_sent'}),/no longer current/);
});

test('supervisor can stop a code check after readback while verification is pending',async()=>{
 const {controller,call}=harness(async()=>privateRequest('support_code'));
 await controller.answered();
 await controller.customerUtterance('I agree.');
 await controller.ownerResponse({request_id:call.pending.id,action:'support_code_sent'});
 controller.customerReadback();
 const old=call.pending.id;
 await controller.customerDeclinedCode();
 assert.equal(call.awaitingSupportCode,false);
 assert.equal(call.pending,null);
 await assert.rejects(controller.ownerResponse({request_id:old,action:'answer',text:'Verified'}),/no longer current/);
});

test('customer renewed consent reopens a fresh support-code request without invoking the decision model',async()=>{
 let decisions=0;
 const {controller,call,spoken}=harness(async()=>{decisions++;return privateRequest('support_code');});
 await controller.answered();
 await controller.customerUtterance('Yes, I agree to the company support code.');
 const stale=call.pending.id;
 await controller.customerDeclinedCode();
 assert.equal(call.supportCodeConsentWithdrawn,true);
 await controller.customerUtterance('Actually I can give you the code now.');
 assert.equal(call.supportCodeConsentWithdrawn,false);
 assert.equal(call.pending.kind,'support_code');
 assert.notEqual(call.pending.id,stale);
 assert.equal(call.awaitingSupportCode,false);
 assert.equal(decisions,1);
 assert.match(spoken.at(-1).text,/hold/i);
 assert.doesNotMatch(JSON.stringify(call.history),/Actually I can give you/);
 await controller.ownerResponse({request_id:call.pending.id,action:'support_code_sent'});
 assert.match(spoken.at(-1).text,/read back.*support code/i);
});

test('volunteered digits after decline are never stored or sent to the model',async()=>{
 let decisions=0;
 const {controller,call,spoken}=harness(async()=>{decisions++;return privateRequest('support_code');});
 await controller.answered();
 await controller.customerUtterance('I agree to the support check.');
 await controller.customerDeclinedCode();
 await controller.customerUtterance('I can give you the code 482731 now.');
 assert.equal(call.supportCodeConsentWithdrawn,true);
 assert.equal(call.pending,null);
 assert.equal(decisions,1);
 assert.doesNotMatch(JSON.stringify(call.history),/482731/);
 assert.match(call.notice,/possible code/i);
 assert.match(spoken.at(-1).text,/hold/i);
 await controller.customerResumedCode();
 assert.equal(call.pending.kind,'support_code');
 assert.equal(call.awaitingSupportCode,false);
 assert.doesNotMatch(JSON.stringify(call.history),/482731/);
});

test('renewed consent with a previously sent code moves straight to a private verification result',async()=>{
 let decisions=0;
 const {controller,call,spoken}=harness(async()=>{decisions++;return privateRequest('support_code');});
 await controller.answered();
 await controller.customerUtterance('Yes, I agree to the company support code.');
 await controller.ownerResponse({request_id:call.pending.id,action:'support_code_sent'});
 assert.equal(call.awaitingSupportCode,true);
 await controller.customerDeclinedCode();
 assert.equal(call.supportCodeWasSentBeforeDecline,true);
 await controller.customerUtterance('Actually I can give you the code 482731 now.');
 assert.equal(call.pending.verification,true);
 assert.equal(call.pending.kind,'question');
 assert.equal(call.supportCodeConsentWithdrawn,false);
 assert.equal(call.awaitingSupportCode,true);
 assert.equal(call.supportCodeReadbackSeen,true);
 assert.equal(decisions,1);
 assert.doesNotMatch(JSON.stringify(call.history),/482731/);
 assert.equal(spoken.at(-1).text,'Thank you. Let me check that on my end.');
 await controller.customerUtterance('The code was 482731.');
 assert.doesNotMatch(JSON.stringify(call.history),/482731/);
 await controller.ownerResponse({request_id:call.pending.id,action:'answer',text:'Verified'});
 assert.equal(call.currentVerification.status,'verified');
 assert.match(spoken.at(-1).text,/Verification is complete/i);
});

test('direct readback resume cannot bypass a code that was never sent',async()=>{
 const {controller,call}=harness(async()=>privateRequest('support_code'));
 await controller.answered();
 await controller.customerUtterance('Yes, I agree.');
 await controller.customerDeclinedCode();
 assert.equal(call.supportCodeWasSentBeforeDecline,false);
 await assert.rejects(controller.customerResumedCodeWithReadback(),{status:409});
});

test('code resume is refused before a customer has declined the company check',async()=>{
 const {controller}=harness(async()=>privateRequest('support_code'));
 await controller.answered();
 await assert.rejects(controller.customerResumedCode(),{status:409});
});

test('newer customer request discards an unresolved older decision',async()=>{
 const releases=[];
 const {controller,spoken}=harness(()=>new Promise(resolve=>releases.push(resolve)));
 await controller.answered();
 const first=controller.customerUtterance('First request');
 const second=controller.customerUtterance('Second request');
 releases[0](reply('Old answer.'));
 await first;
 releases[1](reply('Latest answer.'));
 await second;
 assert.deepEqual(spoken.map(item=>item.text),[payload.opening,'Latest answer.']);
});

test('newer customer request cancels old speech before it enters the media gate',async()=>{
 let release,startedResolve;const started=new Promise(resolve=>startedResolve=resolve);
 const {controller,spoken}=harness(async call=>reply(call.history.at(-1).text),{
  speak:(text)=>text==='First request'?new Promise(resolve=>{release=resolve;startedResolve();}):undefined
 });
 await controller.answered();
 const first=controller.customerUtterance('First request');
 await started;
 const second=controller.customerUtterance('Second request');
 release();
 await Promise.all([first,second]);
 assert.deepEqual(spoken.map(item=>item.text),[payload.opening,'Second request']);
});

test('new customer speech clears previously queued approved audio',async()=>{
 const {controller,clears}=harness(async()=>reply('Can I help?'));
 await controller.answered();
 assert.equal(clears.length,0);
 await controller.customerUtterance('Hello');
 assert.equal(clears.length,1);
});

test('failed playback clear fails closed and does not synthesize another reply',async()=>{
 const {controller,call,spoken,failures}=harness(async()=>reply('New reply'),{clearThrows:true});
 await controller.answered();
 await controller.customerUtterance('Hello');
 assert.equal(call.status,'failed');
 assert.deepEqual(spoken.map(item=>item.text),[payload.opening]);
 assert.deepEqual(failures,['playback_clear_failed']);
});

test('Stop invalidates a delayed decision and requests hangup once',async()=>{
 let release;
 const {controller,spoken,failures,call}=harness(()=>new Promise(resolve=>release=resolve));
 await controller.answered();
 const work=controller.customerUtterance('Please continue.');
 await controller.stop();
 release(reply('This must never play.'));
 await work;
 assert.equal(call.status,'ending');
 assert.deepEqual(failures,['owner_stop']);
 assert.deepEqual(spoken.map(item=>item.text),[payload.opening]);
 controller.ended();
 assert.equal(call.status,'ended');
});

test('synthesis failure stops the call rather than treating an unheard answer as spoken',async()=>{
 const {controller,spoken,failures,call}=harness(async()=>reply('Can I help?'),{
  speak:(text)=>{if(text==='Can I help?')throw new Error('renderer_failed');}
 });
 await controller.answered();
 await assert.rejects(controller.customerUtterance('Hello'),/Controlled call audio failed/);
 assert.equal(call.status,'failed');
 assert.deepEqual(failures,['approved_audio_failed']);
 assert.deepEqual(spoken.map(item=>item.text),[payload.opening]);
});

test('a failed supervisor audio render does not commit the private answer or verification',async()=>{
 const {controller,call,failures}=harness(async()=>privateRequest('verify_status'),{
  speak:text=>{if(/Verification is complete/.test(text))throw new Error('renderer_failed');}
 });
 await controller.answered();
 await controller.customerUtterance('I finished the company check.');
 const id=call.pending.id;
 await assert.rejects(controller.ownerResponse({request_id:id,action:'answer',text:'Verified'}),/Controlled call audio failed/);
 assert.equal(call.status,'failed');
 assert.equal(call.ownerFacts.length,0);
 assert.equal(call.completedRequests.has(id),false);
 assert.equal(call.currentVerification.status,'pending');
 assert.deepEqual(failures,['approved_audio_failed']);
});

test('a newer customer utterance cancels uncommitted supervisor speech',async()=>{
 let release,startedResolve;const started=new Promise(resolve=>startedResolve=resolve);
 const {controller,call}=harness(async()=>privateRequest('ask_owner'),{
  speak:text=>text==='The repair is scheduled.'?new Promise(resolve=>{release=resolve;startedResolve();}):undefined
 });
 await controller.answered();
 await controller.customerUtterance('When is the repair?');
 const id=call.pending.id;
 const submission=controller.ownerResponse({request_id:id,action:'answer',text:'The repair is scheduled.'});
 await started;
 await controller.customerUtterance('Wait, what is the price?');
 release();await submission;
 assert.equal(call.pending.id,id);
 assert.equal(call.ownerFacts.length,0);
 assert.equal(call.completedRequests.has(id),false);
});

test('unsupported code requests and empty model replies become private guidance, never customer speech',async()=>{
 const {controller,call,spoken}=harness(async()=>privateRequest('support_code'));
 call.support_code_readback=false;
 await controller.answered();
 await controller.customerUtterance('What next?');
 assert.equal(call.pending.kind,'question');
 assert.match(call.pending.question,/help/i);
 assert.doesNotMatch(JSON.stringify(spoken),/code|price is missing/i);
 const empty=harness(async()=>reply(''));
 await empty.controller.answered();
 await empty.controller.customerUtterance('Hello?');
 assert.equal(empty.call.pending.kind,'question');
 assert.deepEqual(empty.spoken.map(item=>item.text),[payload.opening,'Please hold a moment while I check that.']);
});
