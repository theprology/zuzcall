import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {generateKeyPairSync,sign} from 'node:crypto';
import {TelnyxVoiceClient,GatedTelnyxTransport,TelnyxTransportError,verifyTelnyxWebhookSignature} from './gated-telnyx-transport.mjs';

const from='+14155550100',to='+14155550123',control='v2:test-control';
const now=1_800_000_000_000,timestamp=String(now/1000);
function keys(){const {privateKey,publicKey}=generateKeyPairSync('ed25519');return {privateKey,publicKey:publicKey.export({format:'der',type:'spki'}).subarray(-32)};}
function signedHeaders(privateKey,content){return {'telnyx-timestamp':timestamp,'telnyx-signature-ed25519':sign(null,Buffer.concat([Buffer.from(timestamp+'|'),Buffer.isBuffer(content)?content:Buffer.from(content)]),privateKey).toString('base64')};}
function harness({fetchOverride,onControlId}={}){
 const requests=[],states=[],frames=[],controlIds=[],key=keys();
 const defaultFetch=async(url,options)=>{
  requests.push({url,options});
  if(url.endsWith('/calls'))return new Response(JSON.stringify({data:{call_control_id:control}}),{status:200,headers:{'Content-Type':'application/json'}});
  if(url.endsWith('/actions/hangup'))return new Response(JSON.stringify({data:{result:'ok'}}),{status:200,headers:{'Content-Type':'application/json'}});
  throw new Error('unexpected_url');
 };
 const client=new TelnyxVoiceClient({apiKey:'hidden-test-key',connectionId:'connection123',callerNumber:from,fetchImpl:fetchOverride??defaultFetch});
 const transport=new GatedTelnyxTransport({enabled:true,client,publicKey:key.publicKey,streamBaseUrl:'wss://voice.example.test/gated-media',webhookUrl:'https://voice.example.test/gated-webhook',render:async()=>{},apiKey:'hidden-openai-test-key',onFrame:(call,frame)=>frames.push({call:call.id,frame}),onCallState:(call,state)=>states.push({call:call.id,state}),onCallControlId:(call,id)=>{controlIds.push({call:call.id,id,assigned:call.callControlId});onControlId?.(call,id);},now:()=>now});
 return {transport,client,key,requests,states,frames,controlIds};
}

test('Voice API dial uses fixed caller, a stream token, both tracks and a stable command ID',async()=>{
 const {transport,requests,controlIds}=harness();
 const {id,callControlId}=await transport.startCall({destination:to,voice:'cedar',missionId:'mission-1'});
 assert.equal(callControlId,control);
 assert.deepEqual(controlIds,[{call:id,id:control,assigned:control}]);
 const request=requests[0];assert.equal(request.url,'https://api.telnyx.com/v2/calls');
 assert.equal(request.options.headers.Authorization,'Bearer hidden-test-key');
 const body=JSON.parse(request.options.body);
 assert.equal(body.from,from);assert.equal(body.to,to);assert.equal(body.connection_id,'connection123');
 assert.equal(body.stream_track,'both_tracks');assert.equal(body.stream_bidirectional_target_legs,'self');
 assert.equal(body.stream_establish_before_call_originate,true);
 assert.equal(Buffer.from(body.client_state,'base64').toString(),id);
 assert.ok(new URL(body.stream_url).searchParams.get('token'));
 assert.ok(body.command_id);assert.equal(Object.hasOwn(body,'record'),false);
 await assert.rejects(transport.startCall({destination:to,voice:'marin',missionId:'mission-2'}),/finish_current_call_first/);
});

test('transport cannot dial when the gated-call feature flag is off',async()=>{
 const {transport,requests}=harness();transport.enabled=false;
 await assert.rejects(transport.startCall({destination:to,voice:'cedar',missionId:'mission-1'}),/gated_calling_disabled/);
 assert.equal(requests.length,0);
});

test('a signed webhook is verified over exact raw bytes, deduplicated and routes answer/hangup',async()=>{
 const {transport,key,states}=harness();
 const {id}=await transport.startCall({destination:to,voice:'cedar',missionId:'mission-1'});
 const raw=Buffer.from(' {"data":{"record_type":"event","event_type":"call.answered","id":"event-1","payload":{"call_control_id":"'+control+'","connection_id":"connection123"}}} ');
 const headers=signedHeaders(key.privateKey,raw);
 assert.equal(verifyTelnyxWebhookSignature({headers,rawBody:raw,publicKey:key.publicKey,now:()=>now}),true);
 assert.equal(verifyTelnyxWebhookSignature({headers,rawBody:Buffer.from(raw.toString().trim()),publicKey:key.publicKey,now:()=>now}),false);
 await transport.handleWebhook(headers,raw);await transport.handleWebhook(headers,raw);
 assert.equal(transport.get(id).answered,true);
 assert.equal(states.filter(x=>x.state==='answered').length,1);
 const ended=Buffer.from(JSON.stringify({data:{record_type:'event',event_type:'call.hangup',id:'event-2',payload:{call_control_id:control}}}));
 await transport.handleWebhook(signedHeaders(key.privateKey,ended),ended);
 assert.equal(transport.get(id).ended,true);
 assert.equal(states.filter(x=>x.state==='ended').length,1);
});

test('media upgrade needs per-call token and Telnyx Ed25519 signature before any start frame',async()=>{
 const {transport,key}=harness();
 const {id}=await transport.startCall({destination:to,voice:'marin',missionId:'mission-1'});
 const call=transport.get(id),url=new URL(call.streamUrl),relative=url.pathname+url.search;
 const ws=new EventEmitter();ws.readyState=1;ws.bufferedAmount=0;ws.sent=[];ws.send=data=>ws.sent.push(JSON.parse(data));
 transport.wss.handleUpgrade=(_req,_socket,_head,callback)=>callback(ws);
 const rejected={destroyed:false,write(){},destroy(){this.destroyed=true;}};
 assert.equal(transport.handleUpgrade({method:'GET',url:relative,headers:{upgrade:'websocket'}},rejected,Buffer.alloc(0)),true);
 assert.equal(rejected.destroyed,true);assert.equal(call.socket,null);
 const headers={upgrade:'websocket',...signedHeaders(key.privateKey,call.streamUrl)};
 assert.equal(transport.handleUpgrade({method:'GET',url:relative,headers},{},Buffer.alloc(0)),true);
 assert.equal(call.socket,ws);
 ws.emit('message',Buffer.from(JSON.stringify({event:'start',stream_id:'stream-1',start:{call_control_id:control,from,to,media_format:{encoding:'PCMU',sample_rate:8000,channels:1}}})));
 await new Promise(resolve=>setImmediate(resolve));
 assert.ok(call.gate);assert.equal(call.gate.streamId,'stream-1');
});

test('out-of-order media before start stays bounded and is delivered only after a valid start',async()=>{
 const {transport,key,frames,states}=harness();
 const {id}=await transport.startCall({destination:to,voice:'cedar',missionId:'mission-1'});
 const call=transport.get(id),url=new URL(call.streamUrl),ws=new EventEmitter();
 ws.readyState=1;ws.bufferedAmount=0;ws.send=()=>{};
 transport.wss.handleUpgrade=(_req,_socket,_head,callback)=>callback(ws);
 transport.handleUpgrade({method:'GET',url:url.pathname+url.search,headers:{upgrade:'websocket',...signedHeaders(key.privateKey,call.streamUrl)}},{},Buffer.alloc(0));
 const media={event:'media',stream_id:'stream-1',media:{track:'inbound',chunk:'1',timestamp:'0',payload:Buffer.alloc(160,0xff).toString('base64')}};
 ws.emit('message',Buffer.from(JSON.stringify(media)));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(frames.length,0);assert.equal(call.gate,null);
 ws.emit('message',Buffer.from(JSON.stringify({event:'start',stream_id:'stream-1',start:{call_control_id:control,from,to,media_format:{encoding:'PCMU',sample_rate:8000,channels:1}}})));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(states.some(x=>x.state==='stream_ready'),true);
 assert.equal(frames.length,1);assert.equal(frames[0].frame.chunk,'1');
});

test('too many pre-start media frames fail closed without delivering customer audio',async()=>{
 const {transport,key,frames,requests}=harness();
 const {id}=await transport.startCall({destination:to,voice:'marin',missionId:'mission-1'});
 const call=transport.get(id),url=new URL(call.streamUrl),ws=new EventEmitter();
 ws.readyState=1;ws.bufferedAmount=0;ws.send=()=>{};
 transport.wss.handleUpgrade=(_req,_socket,_head,callback)=>callback(ws);
 transport.handleUpgrade({method:'GET',url:url.pathname+url.search,headers:{upgrade:'websocket',...signedHeaders(key.privateKey,call.streamUrl)}},{},Buffer.alloc(0));
 for(let chunk=1;chunk<=13;chunk++)ws.emit('message',Buffer.from(JSON.stringify({event:'media',stream_id:'stream-1',media:{track:'inbound',chunk:String(chunk),timestamp:'0',payload:Buffer.alloc(160).toString('base64')}})));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(call.failed,true);assert.equal(frames.length,0);
 assert.equal(requests.filter(x=>x.url.endsWith('/actions/hangup')).length,1);
});

test('signed stream identity is journaled before dial response and before stream_ready',async()=>{
 let releaseDial;const order=[];
 const {transport,key,controlIds}=harness({fetchOverride:async url=>url.endsWith('/calls')?new Promise(resolve=>releaseDial=resolve):new Response('{}',{status:200}),onControlId:()=>order.push('id')});
 transport.onCallState=(_call,state)=>order.push(state);
 const dialing=transport.startCall({destination:to,voice:'cedar',missionId:'mission-1'});
 const call=[...transport.calls.values()][0],url=new URL(call.streamUrl),ws=new EventEmitter();
 ws.readyState=1;ws.bufferedAmount=0;ws.send=()=>{};
 transport.wss.handleUpgrade=(_req,_socket,_head,callback)=>callback(ws);
 transport.handleUpgrade({method:'GET',url:url.pathname+url.search,headers:{upgrade:'websocket',...signedHeaders(key.privateKey,call.streamUrl)}},{},Buffer.alloc(0));
 ws.emit('message',Buffer.from(JSON.stringify({event:'start',stream_id:'stream-1',start:{call_control_id:control,from,to,media_format:{encoding:'PCMU',sample_rate:8000,channels:1}}})));
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(controlIds,[{call:call.id,id:control,assigned:control}]);
 assert.ok(order.indexOf('id')<order.indexOf('stream_ready'));
 releaseDial(new Response(JSON.stringify({data:{call_control_id:control}}),{status:200}));
 assert.equal((await dialing).callControlId,control);
 assert.equal(controlIds.length,1);
});

test('signed answer identity is journaled before the dial response and answer callback',async()=>{
 let releaseDial;const order=[];
 const {transport,key,controlIds}=harness({fetchOverride:async url=>url.endsWith('/calls')?new Promise(resolve=>releaseDial=resolve):new Response('{}',{status:200}),onControlId:()=>order.push('id')});
 transport.onCallState=(_call,state)=>order.push(state);
 const dialing=transport.startCall({destination:to,voice:'cedar',missionId:'mission-1'});
 const call=[...transport.calls.values()][0];
 const raw=Buffer.from(JSON.stringify({data:{record_type:'event',event_type:'call.answered',id:'early-answer',payload:{client_state:Buffer.from(call.id).toString('base64'),call_control_id:control,connection_id:'connection123',from,to}}}));
 await transport.handleWebhook(signedHeaders(key.privateKey,raw),raw);
 assert.deepEqual(controlIds,[{call:call.id,id:control,assigned:control}]);
 assert.ok(order.indexOf('id')<order.indexOf('answered'));
 releaseDial(new Response(JSON.stringify({data:{call_control_id:control}}),{status:200}));
 assert.equal((await dialing).callControlId,control);
 assert.equal(controlIds.length,1);
});

test('journal callback failure blocks the transport and requests hangup before speech',async()=>{
 const {transport,requests,states}=harness({onControlId:()=>{throw new Error('disk_full');}});
 await assert.rejects(transport.startCall({destination:to,voice:'cedar',missionId:'mission-1'}),error=>error instanceof TelnyxTransportError&&error.uncertain===true);
 const call=[...transport.calls.values()][0];
 assert.equal(transport.blocked,true);assert.equal(call.failed,true);assert.equal(call.gate,null);
 assert.equal(requests.filter(x=>x.url.endsWith('/actions/hangup')).length,1);
 assert.equal(states.some(x=>x.state==='failed'),true);
});

test('a failed pre-start stream hangs up when a later signed webhook reveals the call ID',async()=>{
 let releaseDial;const hangups=[];
 const {transport,key,controlIds}=harness({fetchOverride:async(url,options)=>{
  if(url.endsWith('/calls'))return new Promise(resolve=>releaseDial=resolve);
  if(url.endsWith('/actions/hangup')){hangups.push(JSON.parse(options.body));return new Response('{}',{status:200});}
  throw new Error('unexpected_url');
 }});
 const dialing=transport.startCall({destination:to,voice:'cedar',missionId:'mission-1'});
 const call=[...transport.calls.values()][0],url=new URL(call.streamUrl),ws=new EventEmitter();
 ws.readyState=1;ws.bufferedAmount=0;ws.send=()=>{};
 transport.wss.handleUpgrade=(_req,_socket,_head,callback)=>callback(ws);
 transport.handleUpgrade({method:'GET',url:url.pathname+url.search,headers:{upgrade:'websocket',...signedHeaders(key.privateKey,call.streamUrl)}},{},Buffer.alloc(0));
 ws.emit('message',Buffer.from(JSON.stringify({event:'media',stream_id:'stream-1',media:{track:'inbound',chunk:'1',payload:'not base64'}})));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(call.failed,true);assert.equal(hangups.length,0);
 const raw=Buffer.from(JSON.stringify({data:{record_type:'event',event_type:'streaming.failed',id:'late-id',payload:{client_state:Buffer.from(call.id).toString('base64'),call_control_id:control,connection_id:'connection123'}}}));
 await transport.handleWebhook(signedHeaders(key.privateKey,raw),raw);
 assert.equal(controlIds.length,1);assert.equal(hangups.length,1);
 assert.equal(hangups[0].command_id,call.hangupCommandId);
 releaseDial(new Response(JSON.stringify({data:{call_control_id:control}}),{status:200}));
 await assert.rejects(dialing,/stream_failed_before_dial_confirmation/);
 assert.equal(hangups.length,1);
});

test('a signed streaming failure hangs up once and blocks new calls until the hangup webhook',async()=>{
 const {transport,key,requests}=harness();
 const {id}=await transport.startCall({destination:to,voice:'cedar',missionId:'mission-1'});
 const raw=Buffer.from(JSON.stringify({data:{record_type:'event',event_type:'streaming.failed',id:'event-fail',payload:{call_control_id:control}}}));
 const headers=signedHeaders(key.privateKey,raw);
 await transport.handleWebhook(headers,raw);await transport.handleWebhook(headers,raw);
 assert.equal(transport.get(id).failed,true);
 assert.equal(requests.filter(r=>r.url.endsWith('/actions/hangup')).length,1);
 await assert.rejects(transport.startCall({destination:to,voice:'cedar',missionId:'new'}),/finish_current_call_first/);
});

test('a signed media start with the wrong codec is rejected and the call is hung up',async()=>{
 const {transport,key,requests}=harness();
 const {id}=await transport.startCall({destination:to,voice:'cedar',missionId:'mission-1'});
 const call=transport.get(id),url=new URL(call.streamUrl),relative=url.pathname+url.search;
 const ws=new EventEmitter();ws.readyState=1;ws.bufferedAmount=0;ws.sent=[];ws.send=data=>ws.sent.push(JSON.parse(data));
 transport.wss.handleUpgrade=(_req,_socket,_head,callback)=>callback(ws);
 const headers={upgrade:'websocket',...signedHeaders(key.privateKey,call.streamUrl)};
 transport.handleUpgrade({method:'GET',url:relative,headers},{},Buffer.alloc(0));
 ws.emit('message',Buffer.from(JSON.stringify({event:'start',stream_id:'stream-1',start:{call_control_id:control,from,to,media_format:{encoding:'PCMA',sample_rate:8000,channels:1}}})));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(call.gate.closed,true);
 assert.equal(call.failed,true);
 assert.equal(ws.sent.some(event=>event.event==='media'),false);
 assert.equal(requests.filter(r=>r.url.endsWith('/actions/hangup')).length,1);
});

test('a provider timeout is uncertain and never redials automatically',async()=>{
 let attempts=0;
 const client=new TelnyxVoiceClient({apiKey:'hidden',connectionId:'connection123',callerNumber:from,fetchImpl:async()=>{attempts++;throw new Error('timeout');}});
 await assert.rejects(client.dial({destination:to,streamUrl:'wss://voice.example.test/media',webhookUrl:'https://voice.example.test/webhook',clientState:'mission'}),error=>error instanceof TelnyxTransportError&&error.uncertain===true);
 assert.equal(attempts,1);
});

test('unconfirmed hangup retries once with the identical command ID',async()=>{
 const attempts=[];
 const client=new TelnyxVoiceClient({apiKey:'hidden',connectionId:'connection123',callerNumber:from,fetchImpl:async(url,options)=>{
  attempts.push({url,body:options.body});
  if(attempts.length===1)throw new Error('lost_response');
  return new Response('{}',{status:200});
 }});
 await client.hangup(control,'fixed-command-id');
 assert.equal(attempts.length,2);
 assert.deepEqual(attempts.map(x=>JSON.parse(x.body).command_id),['fixed-command-id','fixed-command-id']);
 assert.equal(attempts[0].url,attempts[1].url);
});

test('persistent unconfirmed hangup stays uncertain after one identical retry',async()=>{
 const attempts=[];
 const client=new TelnyxVoiceClient({apiKey:'hidden',connectionId:'connection123',callerNumber:from,fetchImpl:async(_url,options)=>{
  attempts.push(JSON.parse(options.body).command_id);return new Response('{}',{status:503});
 }});
 await assert.rejects(client.hangup(control,'fixed-command-id'),error=>error instanceof TelnyxTransportError&&error.uncertain===true);
 assert.deepEqual(attempts,['fixed-command-id','fixed-command-id']);
});
