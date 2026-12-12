import {createPublicKey,randomBytes,randomUUID,verify} from 'node:crypto';
import {WebSocketServer} from 'ws';
import {buildGatedDial,sameSecret,TelnyxApprovedAudioGate,verifyTelnyxMediaSignature} from './gated-relay-core.mjs';

const spkiPrefix=Buffer.from('302a300506032b6570032100','hex');
const apiBase='https://api.telnyx.com/v2';
const maxPreStartFrames=12;
const maxPreStartBytes=256_000;
const preStartTimeoutMs=1500;

export class TelnyxTransportError extends Error {
 constructor(code,{uncertain=false}={}){super(code);this.code=code;this.uncertain=uncertain;}
}

function validControlId(id){return typeof id==='string'&&id.length>2&&id.length<=256&&/^[a-zA-Z0-9:_-]+$/.test(id);}
function validPreStartMedia(event){
 const payload=event?.media?.payload,chunk=Number(event?.media?.chunk);
 return event?.event==='media'&&typeof event.stream_id==='string'&&event.stream_id.length>0&&event.stream_id.length<=256&&
  ['inbound','outbound'].includes(event.media?.track)&&Number.isSafeInteger(chunk)&&chunk>0&&
  typeof payload==='string'&&payload.length>0&&payload.length<=128000&&/^[A-Za-z0-9+/]+={0,2}$/.test(payload);
}
function publicKeyBytes(value){
 if(Buffer.isBuffer(value)&&value.length===32)return value;
 if(typeof value==='string'&&/^[A-Za-z0-9+/]{43}=$/.test(value)){
  const key=Buffer.from(value,'base64');if(key.length===32)return key;
 }
 throw new Error('invalid_telnyx_public_key');
}
function verifySignature(headers,content,publicKey,now=()=>Date.now()){
 try{
  const timestamp=headers['telnyx-timestamp'];
  const signature=headers['telnyx-signature-ed25519'];
  if(typeof timestamp!=='string'||!/^\d{10}$/.test(timestamp)||Math.abs(now()/1000-Number(timestamp))>300||
     typeof signature!=='string'||!/^[A-Za-z0-9+/]{86}==$/.test(signature))return false;
  const key=createPublicKey({key:Buffer.concat([spkiPrefix,publicKey]),format:'der',type:'spki'});
  return verify(null,Buffer.concat([Buffer.from(timestamp+'|'),content]),key,Buffer.from(signature,'base64'));
 }catch{return false;}
}
export function verifyTelnyxWebhookSignature({headers,rawBody,publicKey,now=()=>Date.now()}){
 return Buffer.isBuffer(rawBody)&&rawBody.length<=64000&&verifySignature(headers,rawBody,publicKeyBytes(publicKey),now);
}

export class TelnyxVoiceClient {
 constructor({apiKey,connectionId,callerNumber,fetchImpl=fetch,timeoutMs=15000}){
  if(typeof apiKey!=='string'||!apiKey||typeof connectionId!=='string'||!connectionId||typeof callerNumber!=='string')throw new Error('invalid_telnyx_client');
  Object.assign(this,{apiKey,connectionId,callerNumber,fetch:fetchImpl,timeoutMs});
 }
 async dial({destination,streamUrl,webhookUrl,clientState,commandId=randomUUID()}){
  const body={...buildGatedDial({connectionId:this.connectionId,callerNumber:this.callerNumber,destination,streamUrl,webhookUrl}),
   client_state:Buffer.from(clientState,'utf8').toString('base64'),command_id:commandId};
  let response;
  try{response=await this.fetch(apiBase+'/calls',{method:'POST',redirect:'error',signal:AbortSignal.timeout(this.timeoutMs),
   headers:{Authorization:'Bearer '+this.apiKey,'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify(body)});}
  catch{throw new TelnyxTransportError('dial_status_unknown',{uncertain:true});}
  if(!response.ok){await response.body?.cancel();throw new TelnyxTransportError('dial_rejected',{uncertain:response.status>=500});}
  let result;try{result=await response.json();}catch{throw new TelnyxTransportError('dial_response_unknown',{uncertain:true});}
  const id=result?.data?.call_control_id;
  if(!validControlId(id))throw new TelnyxTransportError('dial_response_unknown',{uncertain:true});
  return id;
 }
 async hangup(callControlId,commandId=randomUUID()){
  if(!validControlId(callControlId))throw new TelnyxTransportError('invalid_call_control_id');
  const url=apiBase+'/calls/'+encodeURIComponent(callControlId)+'/actions/hangup';
  const body=JSON.stringify({command_id:commandId});
  for(let attempt=0;attempt<2;attempt++){
   let response;
   try{response=await this.fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(this.timeoutMs),
    headers:{Authorization:'Bearer '+this.apiKey,'Content-Type':'application/json',Accept:'application/json'},body});}
   catch{if(attempt===0)continue;throw new TelnyxTransportError('hangup_unconfirmed',{uncertain:true});}
   try{await response.body?.cancel();}catch{}
   if(response.ok)return;
   if(response.status>=500&&attempt===0)continue;
   throw new TelnyxTransportError('hangup_unconfirmed',{uncertain:true});
  }
  throw new TelnyxTransportError('hangup_unconfirmed',{uncertain:true});
 }
}

// The service owns a reservation before POST /calls. Telnyx may open the media
// WebSocket before its dial response because stream establishment is requested
// before origination. A signed start frame can supply the call ID in that race.
export class GatedTelnyxTransport {
 constructor({enabled=false,client,publicKey,streamBaseUrl,webhookUrl,render,apiKey,onFrame=()=>{},onCallState=()=>{},onCallControlId=()=>{},now=()=>Date.now()}){
  if(!(client instanceof TelnyxVoiceClient)||typeof render!=='function'||typeof apiKey!=='string'||!apiKey)throw new Error('invalid_gated_transport');
  const stream=new URL(streamBaseUrl),webhook=new URL(webhookUrl);
  if(stream.protocol!=='wss:'||webhook.protocol!=='https:'||stream.search||stream.hash||!stream.hostname||!webhook.hostname)throw new Error('invalid_gated_urls');
  Object.assign(this,{enabled:enabled===true,client,publicKey:publicKeyBytes(publicKey),streamBaseUrl,webhookUrl,render,apiKey,onFrame,onCallState,onCallControlId,now});
  this.calls=new Map();this.byToken=new Map();this.byControl=new Map();this.seenEvents=new Set();this.blocked=false;
  this.wss=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:128000});
 }
 notify(c,state){try{this.onCallState(c,state);}catch{this.blocked=true;}}
 get(id){return this.calls.get(id)??null;}
 async bindControlId(c,id){
  if(!validControlId(id))throw new TelnyxTransportError('invalid_call_control_id',{uncertain:true});
  if(c.callControlId&&c.callControlId!==id)throw new TelnyxTransportError('call_identity_mismatch',{uncertain:true});
  if(c.callControlId)return;
  c.callControlId=id;this.byControl.set(id,c);
  try{this.onCallControlId(c,id);}
  catch{
   this.blocked=true;
   await this.fail(c,'call_recovery_storage_failed');
   throw new TelnyxTransportError('call_recovery_storage_failed',{uncertain:true});
  }
 }
 async startCall({destination,voice,missionId}){
  if(!this.enabled)throw new TelnyxTransportError('gated_calling_disabled');
  if(this.blocked||[...this.calls.values()].some(c=>!c.ended))throw new TelnyxTransportError('finish_current_call_first');
  if(!['cedar','marin'].includes(voice)||typeof missionId!=='string'||!missionId)throw new TelnyxTransportError('invalid_call_request');
  for(const [oldId,old] of this.calls)if(old.ended)this.calls.delete(oldId);
  const id=randomUUID(),token=randomBytes(32).toString('base64url'),url=new URL(this.streamBaseUrl);
  url.searchParams.set('token',token);
  const c={id,token,streamUrl:url.toString(),destination,voice,missionId,callControlId:null,gate:null,socket:null,answered:false,ended:false,failed:false,
   hangupCommandId:randomUUID(),dialCommandId:randomUUID()};
  this.calls.set(id,c);this.byToken.set(token,c);
  this.notify(c,'connecting');
  if(this.blocked){this.calls.delete(id);this.byToken.delete(token);throw new TelnyxTransportError('call_state_unavailable');}
  try{
   const callControlId=await this.client.dial({destination,streamUrl:c.streamUrl,webhookUrl:this.webhookUrl,clientState:id,commandId:c.dialCommandId});
   if(c.callControlId&&c.callControlId!==callControlId){this.blocked=true;await this.client.hangup(callControlId,c.hangupCommandId).catch(()=>{});await this.fail(c,'call_identity_mismatch');throw new TelnyxTransportError('call_identity_mismatch',{uncertain:true});}
   await this.bindControlId(c,callControlId);
   if(c.ended)throw new TelnyxTransportError('call_ended_during_setup');
   if(c.failed){await this.fail(c,'stream_failed_before_dial_confirmation');throw new TelnyxTransportError('stream_failed_before_dial_confirmation');}
   return {id,callControlId};
  }catch(error){
   if(error instanceof TelnyxTransportError&&error.uncertain){this.blocked=true;await this.fail(c,'dial_status_unknown');}
   else if(!c.callControlId){c.ended=true;c.socket?.close();this.calls.delete(id);this.byToken.delete(token);}
   throw error;
  }
 }
 async fail(c,reason){
  if(c.ended)return;
  const first=!c.failed;
  c.failed=true;
  if(c.gate){try{await c.gate.fail(reason);}catch{this.blocked=true;}}
  else if(c.callControlId){try{c.hangupPromise??=this.client.hangup(c.callControlId,c.hangupCommandId);await c.hangupPromise;}catch{this.blocked=true;}}
  try{c.socket?.close?.();}catch{}
  if(first)this.notify(c,'failed');
 }
 handleUpgrade(req,socket,head){
  let parsed;try{parsed=new URL(req.url,'http://local.invalid');}catch{return false;}
  const path=new URL(this.streamBaseUrl).pathname;
  if(parsed.pathname!==path)return false;
  const reject=()=>{try{socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');}catch{}socket.destroy();};
  if(!this.enabled){reject();return true;}
  const token=parsed.searchParams.get('token'),c=token&&this.byToken.get(token);
  const expected=c&&new URL(c.streamUrl);
  if(req.method!=='GET'||req.headers.upgrade?.toLowerCase()!=='websocket'||!c||c.ended||c.failed||c.socket||
     !sameSecret(token,c.token)||req.url!==expected.pathname+expected.search||
     !verifyTelnyxMediaSignature({headers:req.headers,streamUrl:c.streamUrl,publicKey:this.publicKey,now:this.now})){reject();return true;}
  this.wss.handleUpgrade(req,socket,head,ws=>this.attachMedia(c,ws));
  return true;
 }
 attachMedia(c,ws){
  c.socket=ws;
  let queue=Promise.resolve();
  let preStart=[],preStartBytes=0,preStartTimer=null;
  const clearPreStart=()=>{clearTimeout(preStartTimer);preStartTimer=null;preStart=[];preStartBytes=0;};
  ws.on('message',raw=>{
   queue=queue.then(async()=>{
    if(c.ended||c.failed)return;
    let event;try{event=JSON.parse(raw);}catch{await this.fail(c,'invalid_stream_json');return;}
    if(event.event==='connected')return;
    if(event.event==='media'&&!c.gate){
     const size=Buffer.isBuffer(raw)?raw.length:Buffer.byteLength(raw);
     if(!validPreStartMedia(event)||preStart.length>=maxPreStartFrames||preStartBytes+size>maxPreStartBytes){
      clearPreStart();await this.fail(c,'pre_start_media_invalid');return;
     }
     preStart.push(event);preStartBytes+=size;
     if(!preStartTimer){preStartTimer=setTimeout(()=>{
      clearPreStart();void this.fail(c,'pre_start_timeout').catch(()=>{this.blocked=true;});
     },preStartTimeoutMs);preStartTimer.unref?.();}
     return;
    }
    if(event.event==='start'&&!c.gate){
     const id=event.start?.call_control_id;
     if(!validControlId(id)||c.callControlId&&c.callControlId!==id){clearPreStart();await this.fail(c,'call_identity_mismatch');return;}
     await this.bindControlId(c,id);
     if(c.failed){clearPreStart();await this.fail(c,'stream_failed_before_identity');return;}
     c.gate=new TelnyxApprovedAudioGate({socket:ws,callControlId:id,callerNumber:this.client.callerNumber,destination:c.destination,
      render:this.render,apiKey:this.apiKey,onFrame:frame=>this.onFrame(c,frame),hangup:async(control,reason)=>{
       const first=!c.failed;c.failed=true;c.failureReason=reason;
       if(first)this.notify(c,'failed');
       try{c.hangupPromise??=this.client.hangup(control,c.hangupCommandId);await c.hangupPromise;}catch(error){this.blocked=true;throw error;}
      }});
     if(c.answered)c.gate.markAnswered();
    }
    if(!c.gate){clearPreStart();await this.fail(c,'stream_started_without_identity');return;}
    await c.gate.handleEvent(event);
    if(event.event==='start'&&!c.gate.closed&&c.gate.streamId){
     this.notify(c,'stream_ready');
     const pending=preStart;clearPreStart();
     for(const frame of pending){if(c.failed||c.gate.closed)break;await c.gate.handleEvent(frame);}
    }
   }).catch(async()=>{clearPreStart();try{await this.fail(c,'media_handler_failed');}catch{this.blocked=true;}});
  });
  ws.on('error',()=>{clearPreStart();void this.fail(c,'media_socket_failed').catch(()=>{this.blocked=true;});});
  ws.on('close',()=>{clearPreStart();if(!c.ended)void this.fail(c,'media_socket_closed').catch(()=>{this.blocked=true;});});
 }
 acceptWebhook(headers,rawBody){
  if(!verifyTelnyxWebhookSignature({headers,rawBody,publicKey:this.publicKey,now:this.now}))throw new TelnyxTransportError('invalid_webhook_signature');
  let body;try{body=JSON.parse(rawBody.toString('utf8'));}catch{throw new TelnyxTransportError('invalid_webhook_json');}
  const event=body?.data;
  if(event?.record_type!=='event'||typeof event?.event_type!=='string'||typeof event.id!=='string'||!event.payload||typeof event.payload!=='object')throw new TelnyxTransportError('invalid_webhook_event');
  if(this.seenEvents.has(event.id))return null;
  this.seenEvents.add(event.id);if(this.seenEvents.size>500)this.seenEvents.delete(this.seenEvents.values().next().value);
  return event;
 }
 async processWebhook(event){
  if(!event)return;
  const payload=event.payload;
  let c=this.byControl.get(payload.call_control_id);
  if(!c&&typeof payload.stream_url==='string'){
   try{const url=new URL(payload.stream_url);const token=url.searchParams.get('token');const candidate=token&&this.byToken.get(token);if(candidate?.streamUrl===payload.stream_url)c=candidate;}catch{}
  }
  if(!c&&typeof payload.client_state==='string'){
   try{c=this.calls.get(Buffer.from(payload.client_state,'base64').toString('utf8'));}catch{}
  }
  if(!c||c.ended)return;
  if(payload.call_control_id&&c.callControlId&&payload.call_control_id!==c.callControlId){await this.fail(c,'webhook_identity_mismatch');return;}
  if(payload.connection_id&&payload.connection_id!==this.client.connectionId){await this.fail(c,'webhook_connection_mismatch');return;}
  if(payload.from&&payload.from!==this.client.callerNumber||payload.to&&payload.to!==c.destination){await this.fail(c,'webhook_number_mismatch');return;}
  if(payload.call_control_id)await this.bindControlId(c,payload.call_control_id);
  if(c.failed&&event.event_type!=='call.hangup'){await this.fail(c,'failed_call_identity_resolved');return;}
  if(event.event_type==='call.answered'){
   if(!c.callControlId){await this.fail(c,'answer_without_identity');return;}
   c.answered=true;c.gate?.markAnswered();this.notify(c,'answered');
  }else if(event.event_type==='call.hangup'){
   c.ended=true;c.gate?.end();this.byToken.delete(c.token);if(c.callControlId)this.byControl.delete(c.callControlId);this.notify(c,'ended');
  }else if(event.event_type==='streaming.failed'||event.event_type==='streaming.stopped'){
   await this.fail(c,'provider_stream_failed');
  }
 }
 async handleWebhook(headers,rawBody){await this.processWebhook(this.acceptWebhook(headers,rawBody));}
 async handleHttpWebhook(req,res){
  if(req.method!=='POST'||!req.headers['content-type']?.startsWith('application/json')){res.writeHead(405);res.end();return;}
  let size=0;const parts=[];
  try{for await(const part of req){size+=part.length;if(size>64000)throw new Error('too_large');parts.push(part);}}
  catch{res.writeHead(413);res.end();return;}
  let event;
  try{event=this.acceptWebhook(req.headers,Buffer.concat(parts));}
  catch{res.writeHead(401);res.end();return;}
  res.writeHead(200,{'Content-Type':'text/plain','Cache-Control':'no-store'});res.end('OK');
  // Telnyx needs a quick 2xx; never block the webhook response on a model or
  // a hangup API call. Production integration must track unconfirmed hangups.
  void this.processWebhook(event).catch(()=>{this.blocked=true;});
 }
}
