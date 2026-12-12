// Inactive groundwork for a ZeuxVC-owned Telnyx media path. The caller must
// provide ordered inbound PCMU frames; outbound/monitor audio is handled elsewhere.
const sampleRate=8000;
const maxTurnBytes=sampleRate*2*61; // Includes at most 200 ms of leading context.

export function decodePcmu(pcmu){
 if(!Buffer.isBuffer(pcmu))throw new Error('invalid_pcmu_frame');
 const pcm=Buffer.allocUnsafe(pcmu.length*2);
 for(let i=0;i<pcmu.length;i++){
  const code=(~pcmu[i])&0xff;
  const magnitude=((((code&0x0f)<<3)+0x84)<<((code&0x70)>>4))-0x84;
  pcm.writeInt16LE(code&0x80?-magnitude:magnitude,i*2);
 }
 return pcm;
}

export function wav8k(pcm){
 if(!Buffer.isBuffer(pcm)||!pcm.length||pcm.length%2||pcm.length>maxTurnBytes)throw new Error('invalid_customer_audio');
 const header=Buffer.alloc(44);
 header.write('RIFF',0);header.writeUInt32LE(36+pcm.length,4);header.write('WAVEfmt ',8);
 header.writeUInt32LE(16,16);header.writeUInt16LE(1,20);header.writeUInt16LE(1,22);
 header.writeUInt32LE(sampleRate,24);header.writeUInt32LE(sampleRate*2,28);
 header.writeUInt16LE(2,32);header.writeUInt16LE(16,34);
 header.write('data',36);header.writeUInt32LE(pcm.length,40);
 return Buffer.concat([header,pcm]);
}

// gpt-transcribe is the current file-transcription model. Call audio never
// enters a model while the supervisor has enabled private code readback.
export async function transcribeCustomer({apiKey,pcm,fetchImpl=fetch,signal,timeoutMs=15_000}){
 if(typeof apiKey!=='string'||!apiKey||!Buffer.isBuffer(pcm))throw new Error('transcription_setup_required');
 const form=new FormData();
 form.set('model','gpt-transcribe');
 form.set('response_format','json');
 form.set('file',new Blob([wav8k(pcm)],{type:'audio/wav'}),'customer.wav');
 try{
  const requestSignal=signal?AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]):AbortSignal.timeout(timeoutMs);
  const response=await fetchImpl('https://api.openai.com/v1/audio/transcriptions',{
   method:'POST',redirect:'error',headers:{Authorization:'Bearer '+apiKey},body:form,signal:requestSignal
  });
  if(!response.ok)throw new Error('transcription_unavailable');
  const result=await response.json();
  if(typeof result.text!=='string'||[...result.text].length>4000)throw new Error('invalid_transcript');
  return result.text.trim();
 }catch{throw new Error('transcription_unavailable');}
}

function rms(pcm){
 let energy=0;
 for(let i=0;i<pcm.length;i+=2){const sample=pcm.readInt16LE(i);energy+=sample*sample;}
 return Math.sqrt(energy/(pcm.length/2));
}

export class CustomerTurnSegmenter {
 constructor({transcribe,onTurn,onError=()=>{},isPrivateReadback,
  energyThreshold=450,minSpeechMs=120,endSilenceMs=700,maxTurnMs=60_000,maxPendingTurns=2}={}){
  if(typeof transcribe!=='function'||typeof onTurn!=='function'||typeof onError!=='function'||
     (isPrivateReadback!==undefined&&typeof isPrivateReadback!=='function')||
     !Number.isFinite(energyThreshold)||energyThreshold<100||
     !Number.isInteger(minSpeechMs)||minSpeechMs<20||
     !Number.isInteger(endSilenceMs)||endSilenceMs<200||
     !Number.isInteger(maxTurnMs)||maxTurnMs<1000||maxTurnMs>60_000||
     !Number.isInteger(maxPendingTurns)||maxPendingTurns<1||maxPendingTurns>4)throw new Error('invalid_segmenter_setup');
  Object.assign(this,{transcribe,onTurn,onError,isPrivateReadback,energyThreshold,minSpeechMs,endSilenceMs,maxTurnMs,maxPendingTurns});
  this.controller=new AbortController();this.queue=Promise.resolve();this.pendingTurns=0;
  this.privateReadback=false;this.activePrivate=false;this.privateReleasePending=false;this.privateBoundaryReady=false;
  this.releaseQuietMs=0;this.captureEpoch=0;this.closed=false;
  this.reset();
 }
 reset(){
  for(const part of this.current??[])part.fill(0);
  for(const part of this.preRoll??[])part.fill(0);
  this.current=[];this.preRoll=[];this.preRollMs=0;this.turnMs=0;
  this.speechMs=0;this.silenceMs=0;this.inSpeech=false;
 }
 setPrivateReadbackMode(enabled){
  if(typeof enabled!=='boolean')throw new Error('invalid_readback_mode');
  this.privateReadback=enabled;
  if(!this.isPrivateReadback){
   if(enabled)this.activatePrivate();
   else if(this.activePrivate)this.holdPrivateUntilSilence();
  }
 }
 activatePrivate(){
  if(!this.activePrivate){this.activePrivate=true;this.captureEpoch++;this.reset();}
  this.privateReleasePending=false;this.privateBoundaryReady=false;this.releaseQuietMs=0;
 }
 // A supervisor may cancel halfway through a spoken code. Keep that entire
 // utterance private until a full silence boundary before resuming transcription.
 holdPrivateUntilSilence(){
  if(this.closed)return;
  if(this.privateBoundaryReady){
   this.activePrivate=false;this.privateReleasePending=false;this.privateBoundaryReady=false;
   this.releaseQuietMs=0;this.reset();return;
  }
  if(!this.activePrivate){this.activePrivate=true;this.captureEpoch++;this.reset();}
  this.privateReleasePending=true;this.releaseQuietMs=0;
 }
 acceptTelnyxFrame({track,audio}={}){
  if(track==='outbound')return;
  if(track!=='inbound')throw new Error('invalid_media_track');
  this.pushPcmuFrame(audio);
 }
 pushPcmuFrame(frame){
  if(this.closed)return;
  if(!Buffer.isBuffer(frame)||!frame.length||frame.length>96000)throw new Error('invalid_pcmu_frame');
  const requestedPrivate=this.isPrivateReadback?!!this.isPrivateReadback():this.privateReadback;
  if(requestedPrivate){
   if(!this.activePrivate||this.privateReleasePending)this.activatePrivate();
  }else if(this.activePrivate&&!this.privateReleasePending)this.holdPrivateUntilSilence();
  for(let offset=0;offset<frame.length;offset+=160){
   const part=frame.subarray(offset,Math.min(offset+160,frame.length));
   const durationMs=part.length/sampleRate*1000;
   const pcm=decodePcmu(part);
   const voiced=rms(pcm)>=this.energyThreshold;
   const privateNow=this.activePrivate;
   if(privateNow&&voiced)this.privateBoundaryReady=false;
   if(this.privateReleasePending)this.releaseQuietMs=voiced?0:this.releaseQuietMs+durationMs;
   if(!this.inSpeech){
    if(!privateNow){this.preRoll.push(pcm);this.preRollMs+=durationMs;
     while(this.preRollMs>200&&this.preRoll.length>1){const old=this.preRoll.shift();this.preRollMs-=old.length/2/sampleRate*1000;old.fill(0);}
    }else pcm.fill(0);
    if(voiced){
     this.inSpeech=true;this.speechMs=durationMs;this.turnMs=privateNow?durationMs:this.preRollMs;
     if(!privateNow){this.current=this.preRoll;this.preRoll=[];this.preRollMs=0;}
    }
   }else{
    if(!privateNow)this.current.push(pcm);else pcm.fill(0);
    this.turnMs+=durationMs;
    if(voiced){this.speechMs+=durationMs;this.silenceMs=0;}
    else this.silenceMs+=durationMs;
    if(this.silenceMs>=this.endSilenceMs||this.turnMs>=this.maxTurnMs)this.finishTurn();
   }
   if(this.privateReleasePending&&this.releaseQuietMs>=this.endSilenceMs){
    this.privateReleasePending=false;this.privateBoundaryReady=false;this.releaseQuietMs=0;this.activePrivate=false;
    this.reset();
   }
  }
 }
 finishTurn(){
  if(!this.inSpeech)return;
  const durationMs=this.turnMs,hadSpeech=this.speechMs>=this.minSpeechMs;
  const privateSilenceBoundary=this.activePrivate&&this.silenceMs>=this.endSilenceMs;
  let pcm;
  if(!this.activePrivate&&hadSpeech)pcm=Buffer.concat(this.current);
  this.reset();
  if(privateSilenceBoundary)this.privateBoundaryReady=true;
  if(!hadSpeech)return;
  if(this.pendingTurns>=this.maxPendingTurns){pcm?.fill(0);this.fail('customer_audio_backlog');return;}
  this.pendingTurns++;
  const privateTurn=this.activePrivate,epoch=this.captureEpoch;
  this.queue=this.queue.then(async()=>{
   if(this.closed||this.controller.signal.aborted||!privateTurn&&epoch!==this.captureEpoch)return;
   if(privateTurn){await this.onTurn({kind:'private_readback',durationMs});return;}
   const text=await this.transcribe({pcm,signal:this.controller.signal});
   if(this.closed||this.controller.signal.aborted||epoch!==this.captureEpoch)return;
   if(typeof text!=='string'||!text.trim()||[...text].length>4000)throw new Error('empty_customer_transcript');
   await this.onTurn({kind:'transcript',text:text.trim(),durationMs});
  }).catch(()=>this.fail('customer_transcription_failed')).finally(()=>{pcm?.fill(0);this.pendingTurns--;});
 }
 fail(reason){if(this.closed)return;this.closed=true;this.controller.abort();this.reset();try{this.onError(reason);}catch{}}
 async drain(){await this.queue;}
 close(){if(this.closed)return;this.closed=true;this.controller.abort();this.reset();}
}
