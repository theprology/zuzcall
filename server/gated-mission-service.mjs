import {existsSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {MissionBook,MissionError,decideMission,holdingLine} from './mission-core.mjs';
import {GatedMissionController} from './gated-mission-controller.mjs';
import {CustomerTurnSegmenter,decodePcmu,transcribeCustomer} from './customer-audio.mjs';
import {TelnyxVoiceClient,GatedTelnyxTransport} from './gated-telnyx-transport.mjs';
import {renderLive} from './live-speech.mjs';

const terminal=new Set(['ending','ended','failed','stop_failed','uncertain']);
const monitorLimit=2;
const frameWindow=12;
function publicRoute(value,protocol,path){
 try{
  const url=new URL(value);
  return url.protocol===protocol&&url.pathname===path&&!!url.hostname&&
   !url.username&&!url.password&&!url.search&&!url.hash;
 }catch{return false;}
}

export function pcmuToMonitorPcm24(audio){
 if(!Buffer.isBuffer(audio)||!audio.length||audio.length>96000)throw new Error('invalid_monitor_audio');
 const pcm8=decodePcmu(audio),pcm24=Buffer.allocUnsafe(pcm8.length*3);
 for(let i=0;i<pcm8.length;i+=2){
  const value=pcm8.readInt16LE(i),out=i*3;
  pcm24.writeInt16LE(value,out);pcm24.writeInt16LE(value,out+2);pcm24.writeInt16LE(value,out+4);
 }
 pcm8.fill(0);
 return pcm24;
}

// This service is deliberately separate from the active direct-SIP service.
// It cannot dial until enabled, explicitly validated, and recovery-checked.
export class GatedMissionService {
 constructor({apiKey,config={},transport,client,render=renderLive,transcribe,decide,fetchImpl=fetch}={}){
  this.apiKey=apiKey;
  this.config={enabled:false,providerValidated:false,...config};
  this.book=new MissionBook({decide:decide??(c=>decideMission({apiKey,call:c,fetchImpl,signal:AbortSignal.timeout(30_000)}))});
  this.transcribe=transcribe??(args=>transcribeCustomer({apiKey,...args,fetchImpl}));
  this.runtimes=new Map();this.starts=new Map();this.journal=[];
  this.blockedRecovery=false;this.journalCorrupt=false;this.persistenceFailed=false;this.recoveryChecked=false;
  if(this.config.journalPath&&existsSync(this.config.journalPath)){
   try{
    const saved=JSON.parse(readFileSync(this.config.journalPath,'utf8'));
    if(!Array.isArray(saved)||!saved.every(x=>typeof x.id==='string'&&(x.callControlId===null||typeof x.callControlId==='string')))throw new Error('invalid_journal');
    this.journal=saved;this.blockedRecovery=saved.length>0;
   }catch{this.blockedRecovery=true;this.journalCorrupt=true;}
  }
  if(transport){
   this.transport=transport;
   transport.onCallControlId=(reservation,id)=>this.recordControlId(reservation,id);
   transport.onFrame=(reservation,frame)=>this.onFrame(reservation,frame);
   transport.onCallState=(reservation,state)=>{void this.onCallState(reservation,state).catch(()=>this.failReservation(reservation,'call_state_failed'));};
  }else if(this.setupComplete()){
   const telnyxClient=client??new TelnyxVoiceClient({apiKey:this.config.telnyxApiKey,connectionId:this.config.connectionId,
    callerNumber:this.config.callerNumber,fetchImpl});
   this.transport=new GatedTelnyxTransport({enabled:true,client:telnyxClient,publicKey:this.config.publicKey,
    streamBaseUrl:this.config.streamBaseUrl,webhookUrl:this.config.webhookUrl,render,apiKey,
    onCallControlId:(reservation,id)=>this.recordControlId(reservation,id),
    onFrame:(reservation,frame)=>this.onFrame(reservation,frame),
    onCallState:(reservation,state)=>{void this.onCallState(reservation,state).catch(()=>this.failReservation(reservation,'call_state_failed'));}});
  }else this.transport=null;
 }
 setupComplete(){
  return this.config.enabled===true&&this.config.providerValidated===true&&
   typeof this.apiKey==='string'&&!!this.apiKey&&typeof this.config.telnyxApiKey==='string'&&!!this.config.telnyxApiKey&&
   typeof this.config.connectionId==='string'&&!!this.config.connectionId&&
   /^\+1\d{10}$/.test(this.config.callerNumber??'')&&!!this.config.publicKey&&
   publicRoute(this.config.streamBaseUrl,'wss:','/telnyx/voice/media')&&
   publicRoute(this.config.webhookUrl,'https:','/telnyx/voice/webhook')&&!!this.config.journalPath;
 }
 readiness(){
  const ready=this.setupComplete()&&!!this.transport?.enabled&&this.recoveryChecked&&
   !this.blockedRecovery&&!this.persistenceFailed&&!this.transport.blocked&&this.journal.length===0;
  return {phone_ready:ready,caller_number:ready?this.config.callerNumber:'',
   reason:ready?'Ready for a reviewed controlled-audio call.':this.blockedRecovery?'A previous call needs provider recovery before another can start.':
    !this.recoveryChecked?'Call recovery has not been checked.':'Controlled calling needs its Voice API setup and review. Practice remains available.'};
 }
 persist(){
  if(!this.config.journalPath)throw new Error('call_recovery_storage_missing');
  const temp=this.config.journalPath+'.tmp';
  try{writeFileSync(temp,JSON.stringify(this.journal),{mode:0o600});renameSync(temp,this.config.journalPath);}
  catch(error){this.persistenceFailed=true;this.blockedRecovery=true;throw error;}
 }
 async recover(){
  this.recoveryChecked=true;
  if(this.journalCorrupt||this.persistenceFailed){this.blockedRecovery=true;return;}
  if(!this.journal.length){this.blockedRecovery=false;return;}
  this.blockedRecovery=true;
  // A successful hangup command does not prove a completed far-end hangup.
  // Keep the journal and block dialing until provider records are reconciled.
  for(const entry of this.journal){
   if(!entry.callControlId)continue;
   try{await this.transport?.client?.hangup(entry.callControlId);}catch{}
  }
 }
 recordControlId(reservation,id){
  if(typeof id!=='string'||!id||id.length>256)throw new Error('invalid_call_control_id');
  const rt=this.runtimeFor(reservation);
  const entry=this.journal.find(x=>x.id===reservation?.missionId);
  if(!rt||!entry||entry.callControlId&&entry.callControlId!==id)throw new Error('call_recovery_identity_mismatch');
  if(entry.callControlId===id)return;
  entry.callControlId=id;
  this.persist();
 }
 async start(body){
  const key=body?.client_request_id;
  if(typeof key!=='string'||!/^[-a-zA-Z0-9]{16,80}$/.test(key))throw new MissionError(400,'Missing call request identifier.');
  if(this.starts.has(key))return this.starts.get(key);
  const operation=this.startOnce(body);this.starts.set(key,operation);
  if(this.starts.size>40)this.starts.delete(this.starts.keys().next().value);
  return operation;
 }
 async startOnce(body){
  if(body.mode==='phone'&&!this.readiness().phone_ready)throw new MissionError(503,this.readiness().reason);
  if(body.mode==='phone'&&!/^\+1\d{10}$/.test(body.destination??''))throw new MissionError(400,'This calling profile is configured for +1 destinations.');
  const c=this.book.create(body);
  if(c.mode==='practice')return this.book.snapshot(c);
  const rt={call:c,reservation:null,answered:false,streamReady:false,introStarted:false,controller:null,segmenter:null,
   monitors:new Set(),frames:new Map(),expectedChunk:1,gapTimer:null,deadline:null,watchdog:null};
  c.ownerSeen=Date.now();
  this.runtimes.set(c.id,rt);this.journal.push({id:c.id,callControlId:null});
  try{this.persist();}
  catch{c.status='failed';this.journal=this.journal.filter(x=>x.id!==c.id);this.runtimes.delete(c.id);throw new MissionError(503,'Call recovery storage is not ready. No call was placed.');}
  let dialResult=null;
  try{
   const result=await this.transport.startCall({destination:c.destination,voice:c.voice,missionId:c.id});
   dialResult=result;
   rt.reservation=this.transport.get(result.id)??rt.reservation;
   this.recordControlId(rt.reservation,result.callControlId);
   if(!terminal.has(c.status)&&c.status!=='uncertain'){
    rt.deadline=setTimeout(()=>{void this.stop(c,'Call time limit reached.');},60*60_000);rt.deadline.unref?.();
    rt.watchdog=setInterval(()=>{if(Date.now()-(c.ownerSeen??c.created)>600_000)void this.stop(c,'Owner connection was lost.');},15_000);rt.watchdog.unref?.();
   }
  }catch(error){
   // A signed hangup can arrive before the original dial HTTP request settles.
   // That confirmed end wins over a later setup error or response.
   if(c.status==='ended')return this.book.snapshot(c);
   if(error?.uncertain||rt.reservation?.callControlId||dialResult?.callControlId){
    c.status='uncertain';c.notice='Call setup could not be confirmed. Check Telnyx before another call.';this.blockedRecovery=true;
    // The dial may already be live even when saving its control ID fails.
    // Request hangup immediately; keep the recovery block until a signed end.
    if(rt.reservation)try{await this.transport.fail(rt.reservation,'call_recovery_storage_failed');}catch{}
    else if(dialResult?.callControlId)try{await this.transport.client?.hangup(dialResult.callControlId);}catch{}
   }
   else{c.status='failed';c.notice='The calling service rejected the call. No automatic retry was made.';this.journal=this.journal.filter(x=>x.id!==c.id);try{this.persist();}catch{this.blockedRecovery=true;}this.closeRuntime(rt);}
   c.version++;
  }
  return this.book.snapshot(c);
 }
 runtimeFor(reservation){const rt=this.runtimes.get(reservation?.missionId);if(rt)rt.reservation=reservation;return rt;}
 async onCallState(reservation,state){
  const rt=this.runtimeFor(reservation);if(!rt)return;
  const c=rt.call;
  if(state==='connecting')return;
  if(reservation.callControlId&&this.journal.some(x=>x.id===c.id))this.recordControlId(reservation,reservation.callControlId);
  if(state==='ended'){
   rt.controller?.ended();c.status='ended';c.pending=null;c.version++;
   this.closeRuntime(rt);this.journal=this.journal.filter(x=>x.id!==c.id);
   try{this.persist();if(!this.journal.length&&!this.persistenceFailed)this.blockedRecovery=false;}catch{this.blockedRecovery=true;}
   return;
  }
  if(state==='failed'){
   if(!terminal.has(c.status)){c.status='failed';c.notice='Controlled call audio failed. Check Telnyx before calling again.';c.version++;}
   await rt.controller?.fail('transport_failed');
   rt.segmenter?.close();this.closeMonitors(rt);this.blockedRecovery=true;return;
  }
  if(terminal.has(c.status)||this.blockedRecovery)return;
  if(state==='answered'){rt.answered=true;await this.maybeBegin(rt);return;}
  if(state==='stream_ready'){
   rt.streamReady=true;
   if(!rt.controller){
    if(!reservation.gate)throw new Error('approved_audio_gate_missing');
    rt.controller=new GatedMissionController({book:this.book,call:c,gate:reservation.gate});
    rt.segmenter=new CustomerTurnSegmenter({isPrivateReadback:()=>c.awaitingSupportCode||c.pending?.kind==='support_code'||!!c.pending?.verification,
     transcribe:this.transcribe,onTurn:async turn=>{
      if(turn.kind==='private_readback'){if(c.awaitingSupportCode)rt.controller.customerReadback();}
      else await rt.controller.customerUtterance(turn.text);
     },onError:()=>{void this.failReservation(reservation,'customer_audio_failed');}});
   }
   await this.maybeBegin(rt);return;
  }
 }
 async maybeBegin(rt){
  if(!rt.answered||!rt.streamReady||rt.introStarted||terminal.has(rt.call.status)||this.blockedRecovery||!rt.controller)return;
  rt.introStarted=true;
  try{await rt.controller.answered();}
  catch{await this.failReservation(rt.reservation,'opening_audio_failed');}
 }
 async failReservation(reservation,reason){
  const rt=this.runtimeFor(reservation);if(!rt)return;
  if(terminal.has(rt.call.status))return;
  rt.call.status='failed';rt.call.pending=null;rt.call.notice='Controlled call audio failed. Check Telnyx before calling again.';rt.call.version++;
  this.blockedRecovery=true;rt.segmenter?.close();this.closeMonitors(rt);
  try{await this.transport.fail(reservation,reason);}catch{}
 }
 async onFrame(reservation,frame){
  const rt=this.runtimeFor(reservation);if(!rt||terminal.has(rt.call.status))return;
  const chunk=Number(frame.chunk);
  if(!Number.isSafeInteger(chunk)||chunk<1||chunk<rt.expectedChunk||chunk>rt.expectedChunk+frameWindow||rt.frames.has(chunk)){
   await this.failReservation(reservation,'media_order_invalid');return;
  }
  rt.frames.set(chunk,frame);
  while(rt.frames.has(rt.expectedChunk)){
   const next=rt.frames.get(rt.expectedChunk);rt.frames.delete(rt.expectedChunk);rt.expectedChunk++;
   try{this.processFrame(rt,next);}catch{await this.failReservation(reservation,'media_processing_failed');return;}
  }
  if(rt.frames.size&&!rt.gapTimer){
   rt.gapTimer=setTimeout(()=>{rt.gapTimer=null;if(rt.frames.size)void this.failReservation(reservation,'media_gap');},150);
   rt.gapTimer.unref?.();
  }else if(!rt.frames.size&&rt.gapTimer){clearTimeout(rt.gapTimer);rt.gapTimer=null;}
 }
 processFrame(rt,frame){
  // The provider can stream before the customer answers. Ringback and setup
  // audio cannot become customer turns or public monitor audio.
  if(!rt.answered)return;
  if(!rt.segmenter)throw new Error('customer_audio_not_ready');
  rt.segmenter.acceptTelnyxFrame(frame);
  for(let offset=0;offset<frame.audio.length;offset+=3200){
   const audio=pcmuToMonitorPcm24(frame.audio.subarray(offset,Math.min(offset+3200,frame.audio.length)));
   const line=JSON.stringify({type:'audio',speaker:frame.track==='inbound'?'customer':'assistant',audio:audio.toString('base64')})+'\n';
   audio.fill(0);
   for(const res of rt.monitors){
    if(res.destroyed||res.writableEnded)continue;
    try{res.write(line);if(res.writableLength>256000)res.destroy();}catch{res.destroy();}
   }
  }
 }
 monitor(c,_req,res){
  const rt=this.runtimes.get(c.id);
  if(c.mode!=='phone'||!rt||terminal.has(c.status)||c.status==='ending')throw new MissionError(409,'There is no controlled call to listen to.');
  if(rt.monitors.size>=monitorLimit)throw new MissionError(429,'Close another audio listener first.');
  c.ownerSeen=Date.now();
  res.writeHead(200,{'Content-Type':'application/x-ndjson','Cache-Control':'no-store','X-Accel-Buffering':'no'});res.flushHeaders?.();
  rt.monitors.add(res);
  const timer=setInterval(()=>{if(!res.write(JSON.stringify({type:'heartbeat'})+'\n'))res.destroy();},5000);timer.unref?.();
  res.on('close',()=>{clearInterval(timer);rt.monitors.delete(res);});
  res.write(JSON.stringify({type:'ready',sample_rate:24000})+'\n');
 }
 closeMonitors(rt){for(const res of rt.monitors){try{res.end(JSON.stringify({type:'ended'})+'\n');}catch{}}rt.monitors.clear();}
 closeRuntime(rt){
  clearTimeout(rt.gapTimer);clearTimeout(rt.deadline);clearInterval(rt.watchdog);
  for(const frame of rt.frames.values())frame.audio?.fill(0);rt.frames.clear();
  rt.segmenter?.close();this.closeMonitors(rt);this.runtimes.delete(rt.call.id);
 }
 async owner(c,body){
  if(c.mode==='practice'){this.book.ownerResponse(c,body);return this.book.snapshot(c);}
  const rt=this.runtimes.get(c.id);
  if(!rt?.controller)throw new MissionError(409,'Controlled call audio is not ready.');
  if(c.pending?.verification)rt.segmenter?.holdPrivateUntilSilence();
  return rt.controller.ownerResponse(body);
 }
 async cancelCode(c){
  if(c.mode==='practice'){
   if(!(c.awaitingSupportCode||c.pending?.kind==='support_code'||c.pending?.verification))throw new MissionError(409,'There is no active support-code check to stop.');
   const reply=this.book.withdrawSupportCode(c);this.book.speak(c,reply);
   return this.book.snapshot(c);
  }
  const rt=this.runtimes.get(c.id);
  if(!rt?.controller)throw new MissionError(409,'Controlled call audio is not ready.');
  if(c.awaitingSupportCode||c.pending?.kind==='support_code'||c.pending?.verification)rt.segmenter?.holdPrivateUntilSilence();
  return rt.controller.customerDeclinedCode();
 }
 async resumeCode(c){
  if(c.mode==='practice'){
   this.book.resumeSupportCode(c);
   this.book.add(c,'customer','The customer agreed to resume the company support-code step.');
   this.book.speak(c,holdingLine);
   return this.book.snapshot(c);
  }
  const rt=this.runtimes.get(c.id);
  if(!rt?.controller)throw new MissionError(409,'Controlled call audio is not ready.');
  return rt.controller.customerResumedCode();
 }
 async resumeCodeWithReadback(c){
  if(c.mode==='practice'){
   this.book.resumeSupportCodeWithReadback(c);
   this.book.add(c,'customer','The customer agreed to resume and read back the previously sent company support code. The supervisor checks it privately.');
   this.book.speak(c,'Thank you. Let me check that on my end.');
   return this.book.snapshot(c);
  }
  const rt=this.runtimes.get(c.id);
  if(!rt?.controller)throw new MissionError(409,'Controlled call audio is not ready.');
  return rt.controller.customerResumedCodeWithReadback();
 }
 async stop(c,reason='Owner ended the call.'){
  if(c.mode==='practice'){this.book.endPractice(c);return this.book.snapshot(c);}
  if(terminal.has(c.status)||c.status==='ending')return this.book.snapshot(c);
  const rt=this.runtimes.get(c.id);
  if(!rt){c.status='uncertain';c.notice='Call state is unavailable. Check Telnyx before another call.';this.blockedRecovery=true;return this.book.snapshot(c);}
  rt.segmenter?.close();this.closeMonitors(rt);
  if(rt.controller){await rt.controller.stop(reason);if(c.status==='stop_failed')this.blockedRecovery=true;}
  else if(rt.reservation){c.status='ending';c.pending=null;c.notice=reason;c.version++;
   await this.transport.fail(rt.reservation,'owner_stop').catch(()=>{c.status='stop_failed';this.blockedRecovery=true;});}
  else{c.status='uncertain';this.blockedRecovery=true;}
  return this.book.snapshot(c);
 }
}
