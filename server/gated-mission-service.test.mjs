import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {GatedMissionService,pcmuToMonitorPcm24} from './gated-mission-service.mjs';

function fixture(t,{journal,config={},transportOptions={}}={}){
 const dir=mkdtempSync(join(tmpdir(),'zeuxvc-gated-test-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const journalPath=join(dir,'recovery.json');
 if(journal!==undefined)writeFileSync(journalPath,journal);
 const transport=new FakeTransport(transportOptions);
 const service=new GatedMissionService({apiKey:'test-openai-key',transport,
  config:{enabled:true,providerValidated:true,journalPath,telnyxApiKey:'test-telnyx-key',
   connectionId:'connection123',callerNumber:'+12125550100',publicKey:'test-key',
   streamBaseUrl:'wss://voice.example.test/telnyx/voice/media',webhookUrl:'https://voice.example.test/telnyx/voice/webhook',...config},
  transcribe:async()=> 'Hello',decide:async()=>({kind:'reply',message:'Hello, I can help.',question:'',suggested_reply:''})});
 return {service,transport,journalPath};
}

function body(id='request-000000000001'){
 return {client_request_id:id,mode:'phone',voice:'cedar',destination:'+12125550101',
  mission:'Help the customer with an order.',opening:'Hello, this is the customer support team.',support_code_readback:false};
}

class FakeGate {
 constructor(){this.closed=false;this.streamId='stream-1';this.socket={readyState:1};this.spoken=[];this.clears=0;this.failures=[];}
 markAnswered(){this.answered=true;}
 async speakApproved(text,voice){this.spoken.push({text,voice});}
 clearPlayback(){this.clears++;}
 async fail(reason){this.closed=true;this.failures.push(reason);}
 end(){this.closed=true;}
}

class FakeTransport {
 constructor({beforeReturn,dialError}={}){this.enabled=true;this.blocked=false;this.client={hangups:[],hangup:async id=>{this.client.hangups.push(id);}};
  this.calls=new Map();this.beforeReturn=beforeReturn;this.dialError=dialError;this.failures=[];this.dials=0;}
 async startCall({destination,voice,missionId}){
  this.dials++;
  if(this.dialError)throw this.dialError;
  const reservation={id:'reservation-'+this.dials,missionId,destination,voice,callControlId:'control-'+this.dials,
   gate:new FakeGate(),answered:false,ended:false,failed:false};
  this.calls.set(reservation.id,reservation);
  if(this.beforeReturn)await this.beforeReturn(reservation,this);
  this.onCallControlId?.(reservation,reservation.callControlId);
  return {id:reservation.id,callControlId:reservation.callControlId};
 }
 get(id){return this.calls.get(id)??null;}
 async fail(reservation,reason){this.failures.push(reason);reservation.failed=true;await reservation.gate.fail(reason);}
}

class MonitorResponse extends EventEmitter {
 constructor(){super();this.lines=[];this.destroyed=false;this.writableEnded=false;this.writableLength=0;}
 writeHead(status,headers){this.status=status;this.headers=headers;}
 flushHeaders(){}
 write(line){this.lines.push(line);return true;}
 end(line=''){if(line)this.lines.push(line);this.writableEnded=true;this.emit('close');}
 destroy(){this.destroyed=true;this.emit('close');}
 events(){return this.lines.flatMap(line=>line.trim().split('\n').filter(Boolean).map(JSON.parse));}
}

test('phone calling remains off until validated setup and startup recovery are both complete',async t=>{
 const {service,transport}=fixture(t,{config:{providerValidated:false}});
 assert.equal(service.readiness().phone_ready,false);
 await service.recover();
 assert.equal(service.readiness().phone_ready,false);
 await assert.rejects(()=>service.start(body()),{status:503});
 assert.equal(transport.dials,0);
 const ready=fixture(t);
 assert.equal(ready.service.readiness().phone_ready,false);
 await ready.service.recover();
 assert.equal(ready.service.readiness().phone_ready,true);
});

test('provider URLs must match the dedicated signed webhook and media routes',async t=>{
 const wrong=fixture(t,{config:{webhookUrl:'https://voice.example.test/other'}});
 await wrong.service.recover();
 assert.equal(wrong.service.readiness().phone_ready,false);
 await assert.rejects(()=>wrong.service.start(body()),{status:503});
 assert.equal(wrong.transport.dials,0);
});

test('unknown previous dial stays blocked after startup recovery attempts hangup',async t=>{
 const {service,transport}=fixture(t,{journal:JSON.stringify([{id:'old-mission',callControlId:'old-control'}])});
 await service.recover();
 assert.deepEqual(transport.client.hangups,['old-control']);
 assert.equal(service.readiness().phone_ready,false);
 await assert.rejects(()=>service.start(body()),{status:503});
 assert.equal(transport.dials,0);
});

test('corrupt recovery journal cannot be cleared by an empty in-memory recovery',async t=>{
 const {service}=fixture(t,{journal:'{not-json'});
 await service.recover();
 assert.equal(service.readiness().phone_ready,false);
 assert.equal(service.journalCorrupt,true);
});

test('stream-first and answer-first setup both speak one introduction and late connecting cannot regress',async t=>{
 for(const order of [['stream_ready','answered'],['answered','stream_ready']]){
  const {service,transport}=fixture(t);
  await service.recover();
  const c=service.book.get((await service.start(body('request-'+order.join('-').replaceAll('_','-').padEnd(20,'0')))).id);
  const reservation=transport.get('reservation-1');
  for(const state of order)await service.onCallState(reservation,state);
  await service.onCallState(reservation,'connecting');
  await service.onCallState(reservation,'answered');
  await service.onCallState(reservation,'stream_ready');
  assert.equal(c.status,'active');
  assert.deepEqual(reservation.gate.spoken.map(x=>x.text),[c.opening]);
  assert.deepEqual(reservation.gate.spoken.map(x=>x.voice),['cedar']);
 }
});

test('stream and answer callbacks may both arrive before the dial response',async t=>{
 let service;
 const setup=fixture(t,{transportOptions:{beforeReturn:async reservation=>{
  service.transport.onCallControlId(reservation,reservation.callControlId);
  assert.equal(JSON.parse(readFileSync(service.config.journalPath,'utf8'))[0].callControlId,'control-1');
  await service.onCallState(reservation,'stream_ready');
  await service.onCallState(reservation,'answered');
  await service.onCallState(reservation,'connecting');
 }}});
 service=setup.service;
 await service.recover();
 const snapshot=await service.start(body());
 assert.equal(snapshot.status,'active');
 assert.equal(setup.transport.get('reservation-1').gate.spoken.length,1);
 assert.equal(JSON.parse(readFileSync(setup.journalPath,'utf8'))[0].callControlId,'control-1');
});

test('a signed hangup during setup wins over a later dial error',async t=>{
 let service;
 const setup=fixture(t,{transportOptions:{beforeReturn:async reservation=>{
  await service.onCallState(reservation,'ended');
  throw new Error('dial_finished_after_hangup');
 }}});
 service=setup.service;
 await service.recover();
 const result=await service.start(body());
 assert.equal(result.status,'ended');
 assert.deepEqual(JSON.parse(readFileSync(setup.journalPath,'utf8')),[]);
 assert.equal(service.readiness().phone_ready,true);
});

test('the same request is idempotent and a second live call is refused',async t=>{
 const {service,transport}=fixture(t);
 await service.recover();
 const first=await service.start(body());
 const replay=await service.start(body());
 assert.equal(first.id,replay.id);
 assert.equal(transport.dials,1);
 await assert.rejects(()=>service.start(body('request-000000000002')),{status:503});
 assert.equal(transport.dials,1);
});

test('journal write failure after a successful dial requests hangup and blocks redial',async t=>{
 const {service,transport}=fixture(t);
 await service.recover();
 const persist=service.persist.bind(service);
 let writes=0;
 service.persist=()=>{if(++writes===2)throw new Error('disk_full');return persist();};
 const result=await service.start(body());
 assert.equal(result.status,'uncertain');
 assert.deepEqual(transport.failures,['call_recovery_storage_failed']);
 assert.equal(service.readiness().phone_ready,false);
 await assert.rejects(()=>service.start(body('request-000000000002')),{status:503});
 assert.equal(transport.dials,1);
});

test('a late answer or media-start event cannot reopen a failed call',async t=>{
 const {service,transport}=fixture(t);
 await service.recover();
 const c=service.book.get((await service.start(body())).id);
 const reservation=transport.get('reservation-1');
 await service.onCallState(reservation,'failed');
 await service.onCallState(reservation,'answered');
 await service.onCallState(reservation,'stream_ready');
 assert.equal(c.status,'failed');
 assert.equal(reservation.gate.spoken.length,0);
 assert.equal(service.readiness().phone_ready,false);
});

test('Stop clears queued approved speech before requesting hangup',async t=>{
 const {service,transport}=fixture(t);
 await service.recover();
 const c=service.book.get((await service.start(body())).id);
 const reservation=transport.get('reservation-1');
 await service.onCallState(reservation,'stream_ready');
 await service.onCallState(reservation,'answered');
 await service.stop(c);
 assert.equal(reservation.gate.clears,1);
 assert.deepEqual(reservation.gate.failures,['owner_stop']);
 assert.equal(c.status,'ending');
});

test('private support-code readback is routed to supervisor status without transcription',async t=>{
 const {service,transport}=fixture(t);
 let transcriptionCount=0;
 service.transcribe=async()=>{transcriptionCount++;return 'never needed';};
 service.book.decide=async()=>({kind:'support_code',message:'',question:'',suggested_reply:''});
 await service.recover();
 const c=service.book.get((await service.start({...body(),support_code_readback:true})).id);
 const reservation=transport.get('reservation-1');
 await service.onCallState(reservation,'answered');
 await service.onCallState(reservation,'stream_ready');
 await service.runtimes.get(c.id).controller.customerUtterance('Yes, I consent.');
 assert.equal(c.pending.kind,'support_code');
 await service.owner(c,{request_id:c.pending.id,action:'support_code_sent'});
 assert.equal(c.awaitingSupportCode,true);
 await service.runtimes.get(c.id).segmenter.onTurn({kind:'private_readback',durationMs:800});
 assert.equal(c.pending.verification,true);
 assert.equal(transcriptionCount,0);
});

test('canceling support readback keeps the rest of that utterance out of transcription',async t=>{
 const {service,transport}=fixture(t);
 let transcriptionCount=0;
 service.transcribe=async()=>{transcriptionCount++;return 'Can we discuss the repair?';};
 service.book.decide=async()=>({kind:'support_code',message:'',question:'',suggested_reply:''});
 await service.recover();
 const c=service.book.get((await service.start({...body(),support_code_readback:true})).id);
 const reservation=transport.get('reservation-1');
 await service.onCallState(reservation,'stream_ready');
 await service.onCallState(reservation,'answered');
 await service.runtimes.get(c.id).controller.customerUtterance('Yes, I consent.');
 await service.owner(c,{request_id:c.pending.id,action:'support_code_sent'});
 const segmenter=service.runtimes.get(c.id).segmenter;
 const voice=Buffer.alloc(160,0x80),quiet=Buffer.alloc(160,0xff);
 for(let i=0;i<12;i++)segmenter.pushPcmuFrame(voice);
 await service.cancelCode(c);
 for(let i=0;i<12;i++)segmenter.pushPcmuFrame(voice);
 for(let i=0;i<40;i++)segmenter.pushPcmuFrame(quiet);
 await segmenter.drain();
 assert.equal(transcriptionCount,0);
 for(let i=0;i<12;i++)segmenter.pushPcmuFrame(voice);
 for(let i=0;i<40;i++)segmenter.pushPcmuFrame(quiet);
 await segmenter.drain();
 assert.equal(transcriptionCount,1);
});

test('authenticated supervisor resume waits for a fresh company-code confirmation',async t=>{
 const {service,transport}=fixture(t);
 service.book.decide=async()=>({kind:'support_code',message:'',question:'',suggested_reply:''});
 await service.recover();
 const c=service.book.get((await service.start({...body(),support_code_readback:true})).id);
 const reservation=transport.get('reservation-1');
 await service.onCallState(reservation,'stream_ready');
 await service.onCallState(reservation,'answered');
 await service.runtimes.get(c.id).controller.customerUtterance('Yes, I consent.');
 const oldRequest=c.pending.id;
 await service.cancelCode(c);
 assert.equal(service.book.snapshot(c).support_code_declined,true);
 const resumed=await service.resumeCode(c);
 assert.equal(resumed.support_code_declined,false);
 assert.equal(resumed.pending.kind,'support_code');
 assert.notEqual(resumed.pending.id,oldRequest);
 assert.equal(resumed.awaiting_support_code,false);
 assert.match(reservation.gate.spoken.at(-1).text,/hold/i);
 await service.owner(c,{request_id:resumed.pending.id,action:'support_code_sent'});
 assert.equal(service.book.snapshot(c).awaiting_support_code,true);
 assert.match(reservation.gate.spoken.at(-1).text,/read back.*support code/i);
});

test('a spoken code after renewed consent checks the previously sent code without asking for another',async t=>{
 const {service,transport}=fixture(t);
 service.book.decide=async()=>({kind:'support_code',message:'',question:'',suggested_reply:''});
 await service.recover();
 const c=service.book.get((await service.start({...body(),support_code_readback:true})).id);
 const reservation=transport.get('reservation-1');
 await service.onCallState(reservation,'stream_ready');
 await service.onCallState(reservation,'answered');
 const rt=service.runtimes.get(c.id);
 await rt.controller.customerUtterance('Yes, I consent.');
 await service.owner(c,{request_id:c.pending.id,action:'support_code_sent'});
 await service.cancelCode(c);
 assert.equal(c.supportCodeWasSentBeforeDecline,true);
 await rt.segmenter.onTurn({kind:'transcript',text:'The code is 482731.',durationMs:850});
 assert.equal(c.pending.verification,true);
 assert.equal(c.awaitingSupportCode,true);
 assert.equal(rt.segmenter.isPrivateReadback(),true);
 assert.doesNotMatch(JSON.stringify(c.history),/482731/);
 assert.equal(reservation.gate.spoken.at(-1).text,'Thank you. Let me check that on my end.');
 await service.owner(c,{request_id:c.pending.id,action:'answer',text:'Verified'});
 assert.equal(c.currentVerification.status,'verified');
 assert.equal(c.pending,null);
 assert.doesNotMatch(JSON.stringify(c.history),/482731/);
});

test('monitor receives both audio tracks as 24 kHz PCM and pre-answer media is dropped',async t=>{
 const {service,transport}=fixture(t);
 await service.recover();
 const c=service.book.get((await service.start(body())).id);
 const reservation=transport.get('reservation-1');
 await service.onCallState(reservation,'stream_ready');
 const res=new MonitorResponse();
 service.monitor(c,null,res);
 await service.onFrame(reservation,{chunk:'1',track:'inbound',audio:Buffer.from([0xff])});
 assert.equal(res.events().filter(x=>x.type==='audio').length,0);
 await service.onCallState(reservation,'answered');
 await service.onFrame(reservation,{chunk:'2',track:'inbound',audio:Buffer.from([0xff])});
 await service.onFrame(reservation,{chunk:'3',track:'outbound',audio:Buffer.from([0xff])});
 const events=res.events();
 assert.equal(events[0].sample_rate,24000);
 assert.deepEqual(events.filter(x=>x.type==='audio').map(x=>x.speaker),['customer','assistant']);
 assert.equal(Buffer.from(events[1].audio,'base64').length,6);
 assert.equal(pcmuToMonitorPcm24(Buffer.from([0xff])).length,6);
 res.destroy();
});

test('bad media ordering fails closed and blocks another dial until provider recovery',async t=>{
 const {service,transport}=fixture(t);
 await service.recover();
 const c=service.book.get((await service.start(body())).id);
 const reservation=transport.get('reservation-1');
 await service.onCallState(reservation,'stream_ready');
 await service.onCallState(reservation,'answered');
 await service.onFrame(reservation,{chunk:'14',track:'inbound',audio:Buffer.from([0xff])});
 assert.equal(c.status,'failed');
 assert.deepEqual(transport.failures,['media_order_invalid']);
 assert.equal(service.readiness().phone_ready,false);
 await assert.rejects(()=>service.start(body('request-000000000002')),{status:503});
});
