import {MissionError,bounded,guardDecision,holdingLine,sendingLine,renewedSupportCodeConsent} from './mission-core.mjs';

const terminal=new Set(['ending','ended','failed','stop_failed','uncertain']);
const privateFallback={kind:'ask_owner',question:'I need your help with the customer’s latest request. What should I tell them?',suggested_reply:''};
const readbackHoldingLine='Thank you. Let me check that on my end.';

function speechChunks(value){
 const text=bounded(value,2000,'customer-facing words',true);
 const words=text.split(/\s+/),chunks=[];
 for(let offset=0;offset<words.length;){
  let count=0,length=0;
  while(offset+count<words.length&&count<28){
   const word=words[offset+count];
   if(word.length>240)throw new MissionError(400,'A spoken word is too long.');
   if(count&&length+1+word.length>240)break;
   length+=word.length+(count?1:0);count++;
  }
  if(!count)throw new MissionError(400,'A spoken word is too long.');
  let boundary=0;
  for(let i=8;i<=count;i++)if(/[.!?;:]$/.test(words[offset+i-1]))boundary=i;
  const take=boundary||count;
  chunks.push(words.slice(offset,offset+take).join(' '));
  offset+=take;
 }
 return {text,chunks};
}

function containsPossibleCode(value){
 if((value.match(/\d/g)??[]).length>=4)return true;
 const numberWords='(?:zero|one|two|three|four|five|six|seven|eight|nine|oh)';
 return new RegExp(`\\b${numberWords}(?:[\\s,.-]+${numberWords}){3,}\\b`,'i').test(value);
}

// Inactive until a Telnyx media stream, customer transcription, and authenticated
// owner routes are connected. This controller never creates direct GPT-Live SIP
// sessions and can send public speech only through the approved audio gate.
export class GatedMissionController {
 constructor({book,call,gate,decide=book?.decide}={}){
  if(!book||!call||call.mode!=='phone'||!gate||typeof gate.speakApproved!=='function'||
     typeof gate.fail!=='function'||typeof gate.markAnswered!=='function'||typeof decide!=='function')throw new Error('invalid_gated_mission_setup');
  this.book=book;this.call=call;this.gate=gate;this.decide=decide;
  this.isAnswered=false;this.closed=false;this.epoch=0;this.speechAbort=null;
 }
 snapshot(){return this.book.snapshot(this.call);}
 current(epoch){return !this.closed&&!terminal.has(this.call.status)&&this.epoch===epoch;}
 invalidate(clearPlayback=true){
  this.epoch++;this.speechAbort?.abort();this.speechAbort=null;
  if(clearPlayback&&this.isAnswered&&!this.closed&&!terminal.has(this.call.status)){
   try{this.gate.clearPlayback?.();}
   catch{void this.fail('playback_clear_failed').catch(()=>{});}
  }
  return this.epoch;
 }
 async speak(value,epoch,{record=true}={}){
  const {text,chunks}=speechChunks(value);
  if(!this.current(epoch))return false;
  const abort=new AbortController();this.speechAbort=abort;
  try{
   for(const chunk of chunks){
    if(!this.current(epoch)||abort.signal.aborted)return false;
    await this.gate.speakApproved(chunk,this.call.voice,'',{signal:abort.signal,shouldRelease:()=>this.current(epoch)});
   }
   if(!this.current(epoch)||abort.signal.aborted)return false;
   if(record)this.book.speak(this.call,text);
   return true;
  }catch(error){
   if(error?.message==='speech_superseded'||abort.signal.aborted||!this.current(epoch))return false;
   await this.fail('approved_audio_failed');
   throw new MissionError(502,'Controlled call audio failed. Check the call status before retrying.');
  }finally{if(this.speechAbort===abort)this.speechAbort=null;}
 }
 async answered(){
  if(this.isAnswered||this.closed||terminal.has(this.call.status))return this.snapshot();
  this.isAnswered=true;
  this.gate.markAnswered();
  this.call.status='active';this.call.version++;
  await this.speak(this.call.opening,this.epoch);
  return this.snapshot();
 }
 async customerUtterance(value){
  if(!this.isAnswered||this.closed||terminal.has(this.call.status))throw new MissionError(409,'The controlled call is not active.');
  // The media adapter must disable cloud transcription during readback. Drop an
  // accidental transcript here too; the supervisor hears and checks the code.
  if(this.call.awaitingSupportCode||this.call.pending?.kind==='support_code'||this.call.pending?.verification){
   return this.snapshot();
  }
  const words=bounded(value,2000,'customer words',true);
  if(this.call.supportCodeConsentWithdrawn){
   const renewed=renewedSupportCodeConsent(words);
   const possibleCode=containsPossibleCode(words);
   if(renewed&&possibleCode&&this.call.supportCodeWasSentBeforeDecline)
    return this.customerResumedCodeWithReadback();
   // A volunteered code is not renewed consent. Keep all its digits and words
   // out of mission history and the decision model until the supervisor resumes.
   if(possibleCode){
    const epoch=this.invalidate();
    if(this.closed)return this.snapshot();
    this.call.notice='The customer mentioned a possible code after declining the check. Confirm consent privately before resuming.';
    this.call.version++;
    await this.speak(holdingLine,epoch);
    return this.snapshot();
   }
   if(renewed)return this.customerResumedCode();
  }
  this.book.add(this.call,'customer',words);
  const epoch=this.invalidate();
  if(this.call.pending)return this.snapshot();
  if(this.closed)return this.snapshot();
  this.call.status='checking';this.call.version++;
  let decision;
  try{decision=await this.decide(this.call);}catch{decision=privateFallback;}
  if(!this.current(epoch))return this.snapshot();
  decision=decision&&typeof decision.kind==='string'?guardDecision(decision,this.call):privateFallback;
  if(['reply','end'].includes(decision.kind)&&
     (typeof decision.message!=='string'||!decision.message.trim()))decision=privateFallback;
  if(decision.kind==='reply'){
   this.call.status='active';this.call.version++;
   await this.speak(decision.message,epoch);
  }else if(decision.kind==='end'){
   await this.speak(decision.message,epoch);
   if(this.current(epoch))await this.stop('The customer ended the call.');
  }else if(['ask_owner','owner_send','verify_status','support_code'].includes(decision.kind)){
   try{this.book.requestOwner(this.call,decision);}
   catch(error){
    if(!(error instanceof MissionError)||error.status!==400)throw error;
    this.book.requestOwner(this.call,privateFallback);
   }
   await this.speak(decision.kind==='owner_send'?sendingLine:holdingLine,epoch);
  }else{
   this.book.requestOwner(this.call,privateFallback);
   await this.speak(holdingLine,epoch);
  }
  return this.snapshot();
 }
 customerReadback(){
  if(this.closed||terminal.has(this.call.status))throw new MissionError(409,'The controlled call is not active.');
  if(!this.call.awaitingSupportCode||this.call.pending?.kind==='support_code'||this.call.pending?.verification)return this.snapshot();
  if(this.call.pending)throw new MissionError(409,'A private response is already pending.');
  this.invalidate();
  if(this.closed)return this.snapshot();
  // The segmenter sends only a speech-completed signal, not the audio or code.
  // The employee hears the readback and checks the official company system.
  this.book.add(this.call,'customer','The customer responded during the support verification step. The supervisor checks the result privately.');
  this.call.supportCodeReadbackSeen=true;
  this.book.requestOwner(this.call,{kind:'verify_status',question:'',suggested_reply:''});
  return this.snapshot();
 }
 async ownerResponse(body){
  if(this.closed||terminal.has(this.call.status)||!this.isAnswered)throw new MissionError(409,'The controlled call is not active.');
  if(this.gate.closed||!this.gate.streamId||this.gate.socket?.readyState!==1)throw new MissionError(409,'Reconnect controlled call audio before answering.');
  const draft={...this.call,
   pending:this.call.pending?{...this.call.pending}:null,
   history:this.call.history.map(item=>({...item})),
   ownerFacts:this.call.ownerFacts.map(item=>({...item})),
   currentVerification:this.call.currentVerification?{...this.call.currentVerification}:null,
   completedRequests:new Set(this.call.completedRequests)};
  const result=this.book.ownerResponse(draft,body);
  const epoch=this.invalidate();
  if(this.closed)return this.snapshot();
  const submitted=await this.speak(result.publicText,epoch,{record:false});
  if(!submitted)return this.snapshot();
  for(const field of ['pending','ownerFacts','currentVerification','awaitingSupportCode',
   'supportCodeReadbackSeen','redactSupportCodeInput','completedRequests','status','notice'])this.call[field]=draft[field];
  this.call.version=Math.max(this.call.version,draft.version)+1;
  this.book.speak(this.call,result.publicText);
  return this.snapshot();
 }
 async customerDeclinedCode(){
  if(this.closed||terminal.has(this.call.status)||
     !(this.call.awaitingSupportCode||this.call.pending?.kind==='support_code'||
       this.call.pending?.verification&&this.call.supportCodeReadbackSeen))throw new MissionError(409,'No support-code check is open.');
  const epoch=this.invalidate();
  if(this.closed)return this.snapshot();
  this.book.add(this.call,'customer','The customer withdrew consent to the support-code check.');
  const reply=this.book.withdrawSupportCode(this.call);
  await this.speak(reply,epoch);
  return this.snapshot();
 }
 async customerResumedCode(){
  if(!this.isAnswered||this.closed||terminal.has(this.call.status)||
     !this.call.support_code_readback||!this.call.supportCodeConsentWithdrawn)
   throw new MissionError(409,'There is no declined company support-code step to resume.');
  const epoch=this.invalidate();
  if(this.closed)return this.snapshot();
  this.book.resumeSupportCode(this.call);
  this.book.add(this.call,'customer','The customer agreed to resume the company support-code step.');
  await this.speak(holdingLine,epoch);
  return this.snapshot();
 }
 async customerResumedCodeWithReadback(){
  if(!this.isAnswered||this.closed||terminal.has(this.call.status)||
     !this.call.support_code_readback||!this.call.supportCodeConsentWithdrawn||
     !this.call.supportCodeWasSentBeforeDecline)
   throw new MissionError(409,'There is no previously sent company support code to verify.');
  const epoch=this.invalidate();
  if(this.closed)return this.snapshot();
  this.book.resumeSupportCodeWithReadback(this.call);
  this.book.add(this.call,'customer','The customer agreed to resume and read back the previously sent company support code. The supervisor checks it privately.');
  await this.speak(readbackHoldingLine,epoch);
  return this.snapshot();
 }
 async stop(reason='Owner ended the call.'){
  if(this.closed||['ended','failed'].includes(this.call.status))return this.snapshot();
  this.invalidate();if(this.closed)return this.snapshot();this.closed=true;
  this.call.status='ending';this.call.pending=null;this.call.generation++;
  this.call.notice=reason;this.call.version++;
  try{await this.gate.fail('owner_stop');}
  catch{this.call.status='stop_failed';this.call.notice='Could not confirm disconnection. Check the calling provider.';this.call.version++;}
  return this.snapshot();
 }
 ended(reason='The customer disconnected.'){
  this.invalidate(false);this.closed=true;this.gate.end?.();
  this.call.status='ended';this.call.pending=null;this.call.generation++;
  this.call.notice=reason;this.call.version++;
  return this.snapshot();
 }
 async fail(reason='controlled_media_failed'){
  if(this.closed)return this.snapshot();
  this.invalidate(false);this.closed=true;
  this.call.status='failed';this.call.pending=null;this.call.generation++;
  this.call.notice='Controlled call audio failed. The call was stopped for safety.';this.call.version++;
  try{await this.gate.fail(reason);}
  catch{this.call.status='stop_failed';this.call.notice='Controlled call audio failed and disconnection is unconfirmed. Check the provider.';this.call.version++;}
  return this.snapshot();
 }
}
