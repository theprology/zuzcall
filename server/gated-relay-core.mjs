import {createPublicKey, timingSafeEqual, verify} from 'node:crypto';
import {LIVE_MODEL, normalizedWords} from './live-speech.mjs';

const ed25519SpkiPrefix=Buffer.from('302a300506032b6570032100','hex');
const maxApprovedAudioBytes=1_440_000; // 30 seconds of mono 24 kHz, 16-bit PCM.
const outboundFrameBytes=800; // 100 ms of PCMU at 8 kHz.
const outboundFrameMs=100;
const maxSocketBufferedBytes=16_000; // At most about two seconds of queued PCMU.

function pace(ms,signal){
 return new Promise((resolve,reject)=>{
  if(signal?.aborted){reject(new Error('speech_superseded'));return;}
  let timer;
  const abort=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);reject(new Error('speech_superseded'));};
  timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve();},Math.max(0,ms));
  signal?.addEventListener('abort',abort,{once:true});
 });
}

export function splitApprovedText(text,maxChars=220){
 if(typeof text!=='string'||!text.trim()||[...text].length>2000||maxChars<80||maxChars>400)throw new Error('invalid_approved_speech');
 const segments=[];let segment='';
 for(const word of text.trim().split(/\s+/)){
  if([...word].length>maxChars)throw new Error('approved_word_too_long');
  const candidate=segment?segment+' '+word:word;
  if([...candidate].length>maxChars){segments.push(segment);segment=word;}else segment=candidate;
 }
 if(segment)segments.push(segment);
 if(segments.length>12)throw new Error('approved_speech_too_long');
 return segments;
}

function validNumber(value){return typeof value==='string'&&/^\+1\d{10}$/.test(value);}
function safeURL(value,scheme){
 const url=new URL(value);
 if(url.protocol!==scheme||!url.hostname||url.username||url.password||url.hash)throw new Error('invalid_relay_url');
 return url;
}

export function gatedRelayReadiness(env=process.env){
 const enabled=env.ZEUXVC_GATED_CALLS_ENABLED==='true';
 const hasSecret=name=>!!(env[name]||env[name+'_FILE']);
 const hasRequiredSetup=!!(
  hasSecret('TELNYX_API_KEY')&&env.TELNYX_CONNECTION_ID&&hasSecret('TELNYX_PUBLIC_KEY')&&
  env.ZEUXVC_GATED_STREAM_URL&&env.ZEUXVC_GATED_WEBHOOK_URL&&
  env.ZEUXVC_CALLER_NUMBER&&hasSecret('OPENAI_API_KEY')
 );
 // This module deliberately does not activate the route. Readiness for real
 // calls also requires the HTTP/WS server integration and provider validation.
 return {enabled,configured:enabled&&hasRequiredSetup};
}

// This request is deliberately built only from server-owned configuration.
// The caller cannot select the displayed Mint number or another Telnyx app.
export function buildGatedDial({connectionId,callerNumber,destination,streamUrl,webhookUrl}){
 if(typeof connectionId!=='string'||!/^[-_a-zA-Z0-9]{8,80}$/.test(connectionId))throw new Error('invalid_telnyx_connection');
 if(!validNumber(callerNumber)||!validNumber(destination))throw new Error('invalid_call_number');
 safeURL(streamUrl,'wss:');safeURL(webhookUrl,'https:');
 return {
  connection_id:connectionId,to:destination,from:callerNumber,
  stream_url:streamUrl,webhook_url:webhookUrl,
  stream_track:'both_tracks',stream_codec:'PCMU',
  stream_bidirectional_mode:'rtp',stream_bidirectional_codec:'PCMU',
  stream_bidirectional_target_legs:'self',
  stream_establish_before_call_originate:true,
  enable_reconnect:false
 };
}

// Telnyx signs timestamp + exact stream URL, including the per-call query.
// Pass the raw 32-byte public key from the Telnyx account configuration.
export function verifyTelnyxMediaSignature({headers,streamUrl,publicKey,now=()=>Date.now()}){
 try{
  const timestamp=headers['telnyx-timestamp'];
  const signature=headers['telnyx-signature-ed25519'];
  if(typeof timestamp!=='string'||!/^\d{10}$/.test(timestamp)||Math.abs(now()/1000-Number(timestamp))>300)return false;
  if(typeof signature!=='string'||!/^[A-Za-z0-9+/]{86}==$/.test(signature))return false;
  if(!Buffer.isBuffer(publicKey)||publicKey.length!==32)return false;
  safeURL(streamUrl,'wss:');
  const key=createPublicKey({key:Buffer.concat([ed25519SpkiPrefix,publicKey]),format:'der',type:'spki'});
  return verify(null,Buffer.from(timestamp+'|'+streamUrl),key,Buffer.from(signature,'base64'));
 }catch{return false;}
}

export function sameSecret(a,b){
 if(typeof a!=='string'||typeof b!=='string')return false;
 const aa=Buffer.from(a),bb=Buffer.from(b);
 return aa.length===bb.length&&timingSafeEqual(aa,bb);
}

// The renderer must finish and return a matching transcript before any audio
// can enter this conversion. Streaming prefixes cannot satisfy that contract.
export function verifiedPcm24(result,approvedText){
 if(!result||result.model!==LIVE_MODEL||result.mime!=='audio/wav'||!Buffer.isBuffer(result.audio)||
    typeof result.transcript!=='string'||normalizedWords(result.transcript)!==normalizedWords(approvedText))throw new Error('unapproved_voice_result');
 const wave=result.audio;
 if(wave.length<44||wave.toString('ascii',0,4)!=='RIFF'||wave.toString('ascii',8,16)!=='WAVEfmt '||
    wave.toString('ascii',36,40)!=='data'||wave.readUInt32LE(4)!==wave.length-8||
    wave.readUInt32LE(16)!==16||wave.readUInt16LE(20)!==1||wave.readUInt16LE(22)!==1||
    wave.readUInt32LE(24)!==24000||wave.readUInt16LE(34)!==16||
    wave.readUInt32LE(40)!==wave.length-44||wave.length-44>maxApprovedAudioBytes||
    (wave.length-44)%6!==0)throw new Error('invalid_approved_wave');
 return wave.subarray(44);
}

function encodeMulaw(sample){
 const sign=sample<0?0x80:0;
 let magnitude=Math.min(Math.abs(sample),32635)+0x84;
 let exponent=7;
 for(let mask=0x4000;exponent>0&&!(magnitude&mask);mask>>=1)exponent--;
 const mantissa=(magnitude>>(exponent+3))&0x0f;
 return (~(sign|(exponent<<4)|mantissa))&0xff;
}

export function pcm24ToPcmu8(pcm){
 if(!Buffer.isBuffer(pcm)||!pcm.length||pcm.length%6!==0||pcm.length>maxApprovedAudioBytes)throw new Error('invalid_pcm');
 const out=Buffer.alloc(pcm.length/6);
 for(let i=0,j=0;i<pcm.length;i+=6,j++){
  // Average each three-sample group before decimation to reduce aliasing.
  const sample=Math.round((pcm.readInt16LE(i)+pcm.readInt16LE(i+2)+pcm.readInt16LE(i+4))/3);
  out[j]=encodeMulaw(sample);
 }
 return out;
}

export class TelnyxApprovedAudioGate {
 constructor({socket,callControlId,callerNumber,destination,render,apiKey,hangup,onFrame=()=>{},paceImpl=pace,now=()=>Date.now()}){
  if(!socket||typeof socket.send!=='function'||typeof render!=='function'||typeof hangup!=='function'||
     typeof callControlId!=='string'||!callControlId||!validNumber(callerNumber)||!validNumber(destination))throw new Error('invalid_gate_setup');
  Object.assign(this,{socket,callControlId,callerNumber,destination,render,apiKey,hangup,onFrame,pace:paceImpl,now});
  this.streamId=null;this.answered=false;this.closed=false;this.abort=new AbortController();this.failure=null;
  this.playbackEpoch=0;this.activeSpeech=null;
 }
 markAnswered(){if(!this.closed)this.answered=true;}
 async handleEvent(event){
  if(this.closed)return;
  if(!event||typeof event!=='object'){await this.fail('invalid_stream_event');return;}
  if(event.event==='connected'||event.event==='mark'||event.event==='dtmf')return;
  if(event.event==='start'){
   const f=event.start?.media_format;
   if(this.streamId||!event.stream_id||event.start?.call_control_id!==this.callControlId||
      event.start?.from!==this.callerNumber||event.start?.to!==this.destination||
      f?.encoding!=='PCMU'||f?.sample_rate!==8000||f?.channels!==1){await this.fail('unexpected_stream_start');return;}
   this.streamId=event.stream_id;return;
  }
  if(event.event==='media'){
   const payload=event.media?.payload;
   if(!this.streamId||event.stream_id!==this.streamId||!['inbound','outbound'].includes(event.media?.track)||
      typeof payload!=='string'||payload.length>128000||!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)){
    await this.fail('invalid_stream_media');return;
   }
   const audio=Buffer.from(payload,'base64');
   if(!audio.length||audio.length>96000){await this.fail('invalid_stream_media');return;}
   try{await this.onFrame({track:event.media.track,audio,chunk:event.media.chunk,timestamp:event.media.timestamp});}
   catch{await this.fail('monitor_unavailable');}
   return;
  }
  if(event.event==='stop'||event.event==='error'){await this.fail('stream_stopped');return;}
  await this.fail('unknown_stream_event');
 }
 async speakApproved(text,voice,brief='',{signal,shouldRelease}={}){
  if(this.closed||!this.streamId||!this.answered||this.socket.readyState!==1)throw new Error('stream_not_ready');
  if(!['cedar','marin'].includes(voice)||typeof brief!=='string'||brief.length>4000)throw new Error('invalid_approved_speech');
  const segments=splitApprovedText(text);
  if(this.activeSpeech&&this.activeSpeech.epoch===this.playbackEpoch)throw new Error('speech_already_active');
  const turn={epoch:this.playbackEpoch,abort:new AbortController()};this.activeSpeech=turn;
  let sent=false;
  const current=()=>{
   try{return !signal?.aborted&&!turn.abort.signal.aborted&&this.playbackEpoch===turn.epoch&&(!shouldRelease||shouldRelease()===true);}
   catch{return false;}
  };
  const renderSignal=AbortSignal.any([this.abort.signal,turn.abort.signal,...(signal?[signal]:[])]);
  const ensureCurrent=()=>{
   if(this.closed)throw new Error('stream_closed');
   if(!current()){
    // An owner or customer update can arrive during a pacing wait or while
    // rendering the next segment. Retract already queued playback as well.
    if(sent&&this.playbackEpoch===turn.epoch)this.clearPlayback();
    throw new Error('speech_superseded');
   }
  };
  const pause=async ms=>{
   try{await this.pace(ms,renderSignal);}
   catch{
    ensureCurrent();
    await this.fail('outbound_media_unavailable');throw new Error('stream_closed');
   }
   ensureCurrent();
  };
  const renderSegment=async segment=>{
   ensureCurrent();
   try{return await this.render({apiKey:this.apiKey,text:segment,voice,brief,signal:renderSignal});}
   catch(error){ensureCurrent();await this.fail('voice_render_failed');throw error;}
  };
  try{
   ensureCurrent();
   let nextRender=renderSegment(segments[0]);
   for(let index=0;index<segments.length;index++){
    const result=await nextRender;
    ensureCurrent();
    let audio;
    try{audio=pcm24ToPcmu8(verifiedPcm24(result,segments[index]));}
    catch(error){await this.fail('voice_not_approved');throw error;}
    if(!audio.length){await this.fail('empty_approved_audio');throw new Error('empty_approved_audio');}
    nextRender=index+1<segments.length?renderSegment(segments[index+1]):null;
    // The next segment is prepared while the verified current one plays.
    nextRender?.catch(()=>{});
    let nextSendAt=this.now();
    for(let offset=0;offset<audio.length;offset+=outboundFrameBytes){
     ensureCurrent();
     const delay=nextSendAt-this.now();if(delay>0)await pause(delay);
     let attempts=0;
     while(this.socket.bufferedAmount>maxSocketBufferedBytes){
      if(++attempts>100){await this.fail('outbound_media_backpressure');throw new Error('stream_closed');}
      await pause(20);
     }
     ensureCurrent();
     if(this.socket.readyState!==1||!Number.isFinite(this.socket.bufferedAmount)){
      await this.fail('outbound_media_unavailable');throw new Error('stream_closed');
     }
     try{this.socket.send(JSON.stringify({event:'media',media:{payload:audio.subarray(offset,offset+outboundFrameBytes).toString('base64')}}));}
     catch{await this.fail('outbound_media_unavailable');throw new Error('stream_closed');}
     sent=true;nextSendAt=this.now()+outboundFrameMs;
    }
   }
  }finally{if(this.activeSpeech===turn)this.activeSpeech=null;}
 }
 clearPlayback(){
  if(this.closed)throw new Error('stream_closed');
  this.playbackEpoch++;this.activeSpeech?.abort.abort();this.activeSpeech=null;
  if(this.socket.readyState!==1||!Number.isFinite(this.socket.bufferedAmount)||this.socket.bufferedAmount>maxSocketBufferedBytes){
   void this.fail('playback_clear_unavailable').catch(()=>{});throw new Error('stream_closed');
  }
  try{this.socket.send(JSON.stringify({event:'clear'}));}
  catch{void this.fail('playback_clear_unavailable').catch(()=>{});throw new Error('stream_closed');}
 }
 async fail(reason){
  if(this.closed)return this.failure;
  this.closed=true;this.playbackEpoch++;this.activeSpeech?.abort.abort();this.activeSpeech=null;this.abort.abort();
  if(this.socket.readyState===1){try{this.socket.send(JSON.stringify({event:'clear'}));}catch{}}
  this.failure=Promise.resolve().then(()=>this.hangup(this.callControlId,reason));
  return this.failure;
 }
 end(){this.closed=true;this.playbackEpoch++;this.activeSpeech?.abort.abort();this.activeSpeech=null;this.abort.abort();}
}
