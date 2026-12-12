import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {wav,LIVE_MODEL} from './live-speech.mjs';
import {buildGatedDial,gatedRelayReadiness,verifyTelnyxMediaSignature,verifiedPcm24,pcm24ToPcmu8,splitApprovedText,TelnyxApprovedAudioGate} from './gated-relay-core.mjs';

const from='+14155550100',to='+14155550123',control='v2:test-control';
const start={event:'start',stream_id:'stream-one',start:{call_control_id:control,from,to,media_format:{encoding:'PCMU',sample_rate:8000,channels:1}}};
const goodAudio=()=>{
 const pcm=Buffer.alloc(48000);
 for(let i=0;i<24000;i++)pcm.writeInt16LE(Math.round(Math.sin(i/13)*6000),i*2);
 return {model:LIVE_MODEL,mime:'audio/wav',audio:wav(pcm),transcript:'Please hold while I check.'};
};
function harness(render,{paceImpl=async()=>{}}={}){
 const events=[],hangups=[],frames=[];
 const socket={readyState:1,bufferedAmount:0,send:data=>events.push(JSON.parse(data))};
 const gate=new TelnyxApprovedAudioGate({socket,callControlId:control,callerNumber:from,destination:to,render,apiKey:'test',hangup:async(id,reason)=>hangups.push({id,reason}),onFrame:f=>frames.push(f),paceImpl});
 return {gate,events,hangups,frames};
}

test('gated Telnyx dial keeps the configured caller and sends media to the outbound leg',()=>{
 const body=buildGatedDial({connectionId:'connection123',callerNumber:from,destination:to,streamUrl:'wss://voice.example.test/media?token=private',webhookUrl:'https://voice.example.test/webhook'});
 assert.equal(body.from,from);assert.equal(body.to,to);
 assert.equal(body.stream_track,'both_tracks');assert.equal(body.stream_bidirectional_mode,'rtp');
 assert.equal(body.stream_bidirectional_target_legs,'self');assert.equal(body.stream_establish_before_call_originate,true);
 assert.equal(body.stream_codec,'PCMU');assert.equal(body.stream_bidirectional_codec,'PCMU');
 assert.equal(Object.hasOwn(body,'record'),false);
 assert.throws(()=>buildGatedDial({connectionId:'connection123',callerNumber:from,destination:to,streamUrl:'ws://voice.example.test/media',webhookUrl:'https://voice.example.test/webhook'}));
});
test('gated calling is disabled by default even if the existing SIP account works',()=>{
 assert.deepEqual(gatedRelayReadiness({ZEUXVC_SIP_USERNAME:'existing',ZEUXVC_SIP_PASSWORD:'existing'}),{enabled:false,configured:false});
 assert.deepEqual(gatedRelayReadiness({ZEUXVC_GATED_CALLS_ENABLED:'true'}),{enabled:true,configured:false});
});

test('Telnyx stream signature requires the exact URL and a fresh timestamp',()=>{
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const raw=publicKey.export({format:'der',type:'spki'}).subarray(-32);
 const now=1_800_000_000_000, timestamp=String(now/1000),streamUrl='wss://voice.example.test/media?token=private';
 const signature=sign(null,Buffer.from(timestamp+'|'+streamUrl),privateKey).toString('base64');
 const args={headers:{'telnyx-timestamp':timestamp,'telnyx-signature-ed25519':signature},streamUrl,publicKey:raw,now:()=>now};
 assert.equal(verifyTelnyxMediaSignature(args),true);
 assert.equal(verifyTelnyxMediaSignature({...args,streamUrl:streamUrl+'x'}),false);
 assert.equal(verifyTelnyxMediaSignature({...args,now:()=>now+301000}),false);
});

test('unverified audio is never forwarded; a completed exact script is encoded as 8 kHz PCMU',async()=>{
 let release;
 const {gate,events,hangups}=harness(()=>new Promise(resolve=>release=resolve));
 await gate.handleEvent(start);gate.markAnswered();
 const speaking=gate.speakApproved('Please hold while I check.','cedar');
 assert.equal(events.length,0);
 release(goodAudio());await speaking;
 const sent=events.filter(event=>event.event==='media');
 assert.equal(sent.length,10);assert.ok(sent.every(frame=>Buffer.from(frame.media.payload,'base64').length===800));
 assert.equal(hangups.length,0);
});

test('a changed speech transcript clears the stream and hangs up without forwarding audio',async()=>{
 const {gate,events,hangups}=harness(async()=>({...goodAudio(),transcript:'I can change the price.'}));
 await gate.handleEvent(start);gate.markAnswered();
 await assert.rejects(gate.speakApproved('Please hold while I check.','marin'),/unapproved_voice_result/);
 assert.equal(events.some(event=>event.event==='media'),false);
 assert.equal(events.at(-1).event,'clear');
 assert.deepEqual(hangups,[{id:control,reason:'voice_not_approved'}]);
});

test('stream failure during synthesis prevents any later speech and invokes hangup once',async()=>{
 let release;
 const {gate,events,hangups}=harness(()=>new Promise(resolve=>release=resolve));
 await gate.handleEvent(start);gate.markAnswered();
 const speaking=gate.speakApproved('Please hold while I check.','cedar');
 await gate.handleEvent({event:'error'});
 release(goodAudio());await assert.rejects(speaking,/stream_closed/);
 await gate.handleEvent({event:'stop'});
 assert.equal(events.some(event=>event.event==='media'),false);
 assert.equal(events.filter(event=>event.event==='clear').length,1);
 assert.deepEqual(hangups,[{id:control,reason:'stream_stopped'}]);
});

test('a newer customer turn cancels a rendered reply before any Telnyx media is released',async()=>{
 let release,current=true;
 const {gate,events,hangups}=harness(()=>new Promise(resolve=>release=resolve));
 await gate.handleEvent(start);gate.markAnswered();
 const speaking=gate.speakApproved('Please hold while I check.','cedar','',{shouldRelease:()=>current});
 current=false;release(goodAudio());
 await assert.rejects(speaking,/speech_superseded/);
 assert.equal(events.length,0);
 assert.equal(hangups.length,0);
});

test('clearPlayback drops queued Telnyx speech without ending the call',async()=>{
 const {gate,events,hangups}=harness(async()=>goodAudio());
 await gate.handleEvent(start);gate.markAnswered();
 await gate.speakApproved('Please hold while I check.','cedar');
 await gate.clearPlayback();
 assert.equal(events.at(-1).event,'clear');
 assert.equal(gate.closed,false);assert.equal(hangups.length,0);
});

test('clearPlayback aborts an older paced reply so it cannot send more frames',async()=>{
 const pause=(_ms,signal)=>new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));
 const {gate,events,hangups}=harness(async()=>goodAudio(),{paceImpl:pause});
 await gate.handleEvent(start);gate.markAnswered();
 const speaking=gate.speakApproved('Please hold while I check.','cedar');
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(events.filter(event=>event.event==='media').length,1);
 gate.clearPlayback();
 await assert.rejects(speaking,/speech_superseded/);
 assert.equal(events.filter(event=>event.event==='media').length,1);
 assert.equal(events.filter(event=>event.event==='clear').length,1);
 assert.equal(hangups.length,0);
});

test('an owner abort during pacing clears frames already queued for playback',async()=>{
 const controller=new AbortController();
 const {gate,events,hangups}=harness(async()=>goodAudio(),{paceImpl:async()=>controller.abort()});
 await gate.handleEvent(start);gate.markAnswered();
 await assert.rejects(gate.speakApproved('Please hold while I check.','cedar','',{signal:controller.signal}),/speech_superseded/);
 assert.equal(events.filter(event=>event.event==='media').length,1);
 assert.equal(events.at(-1).event,'clear');
 assert.equal(hangups.length,0);
});

test('a changed release decision during pacing clears the prior frames',async()=>{
 let current=true;
 const {gate,events,hangups}=harness(async()=>goodAudio(),{paceImpl:async()=>{current=false;}});
 await gate.handleEvent(start);gate.markAnswered();
 await assert.rejects(gate.speakApproved('Please hold while I check.','marin','',{shouldRelease:()=>current}),/speech_superseded/);
 assert.equal(events.filter(event=>event.event==='media').length,1);
 assert.equal(events.at(-1).event,'clear');
 assert.equal(hangups.length,0);
});

test('bounded pacing waits for short WebSocket backpressure without discarding approved speech',async()=>{
 let waits=0;
 const {gate,events,hangups}=harness(async()=>goodAudio(),{paceImpl:async()=>{if(++waits===3)gate.socket.bufferedAmount=0;}});
 await gate.handleEvent(start);gate.markAnswered();gate.socket.bufferedAmount=80000;
 await gate.speakApproved('Please hold while I check.','cedar');
 assert.ok(waits>=3);assert.equal(events.filter(event=>event.event==='media').length,10);
 assert.equal(hangups.length,0);
});

test('approved PCMU is paced rather than queued in one WebSocket burst',async()=>{
 const pauses=[];
 const {gate,events}=harness(async()=>goodAudio(),{paceImpl:async ms=>{pauses.push(ms);}});
 await gate.handleEvent(start);gate.markAnswered();
 await gate.speakApproved('Please hold while I check.','cedar');
 assert.equal(events.filter(event=>event.event==='media').length,10);
 assert.ok(pauses.length>=9);assert.ok(pauses.every(ms=>ms>0));
});

test('persistent WebSocket backpressure fails closed without releasing audio',async()=>{
 const {gate,events,hangups}=harness(async()=>goodAudio());
 await gate.handleEvent(start);gate.markAnswered();gate.socket.bufferedAmount=80000;
 await assert.rejects(gate.speakApproved('Please hold while I check.','cedar'),/stream_closed/);
 assert.equal(events.some(event=>event.event==='media'),false);
 assert.deepEqual(hangups,[{id:control,reason:'outbound_media_backpressure'}]);
});

test('long approved replies are split into separately verified speech clips',async()=>{
 const message=Array(60).fill('Thank you for explaining that.').join(' ');
 const segments=splitApprovedText(message),rendered=[];
 const {gate,events,hangups}=harness(async({text})=>{rendered.push(text);return {...goodAudio(),transcript:text};});
 await gate.handleEvent(start);gate.markAnswered();
 await gate.speakApproved(message,'marin');
 assert.ok(segments.length>1);assert.deepEqual(rendered,segments);
 assert.equal(events.filter(event=>event.event==='media').length,segments.length*10);
 assert.equal(hangups.length,0);
});

test('a failed playback clear hangs up instead of continuing with stale speech',async()=>{
 const {gate,events,hangups}=harness(async()=>goodAudio());
 await gate.handleEvent(start);gate.markAnswered();
 gate.socket.send=()=>{throw new Error('socket_failed');};
 assert.throws(()=>gate.clearPlayback(),/stream_closed/);
 await gate.failure;
 assert.equal(gate.closed,true);
 assert.deepEqual(hangups,[{id:control,reason:'playback_clear_unavailable'}]);
 assert.equal(events.some(event=>event.event==='media'),false);
});

test('clearPlayback hangs up if old audio is trapped behind a large socket queue',async()=>{
 const {gate,hangups}=harness(async()=>goodAudio());
 await gate.handleEvent(start);gate.markAnswered();gate.socket.bufferedAmount=17000;
 assert.throws(()=>gate.clearPlayback(),/stream_closed/);
 await gate.failure;
 assert.deepEqual(hangups,[{id:control,reason:'playback_clear_unavailable'}]);
});

test('both call tracks reach the monitor callback, while mismatched stream identity fails closed',async()=>{
 const {gate,frames,events,hangups}=harness(async()=>goodAudio());
 await gate.handleEvent(start);
 const base=Buffer.alloc(160,0xff).toString('base64');
 await gate.handleEvent({event:'media',stream_id:'stream-one',media:{track:'inbound',payload:base,chunk:'1',timestamp:'0'}});
 await gate.handleEvent({event:'media',stream_id:'stream-one',media:{track:'outbound',payload:base,chunk:'2',timestamp:'160'}});
 assert.deepEqual(frames.map(frame=>frame.track),['inbound','outbound']);
 await gate.handleEvent({event:'media',stream_id:'other-stream',media:{track:'inbound',payload:base}});
 assert.equal(events.some(event=>event.event==='media'),false);
 assert.equal(hangups.length,1);
});

test('approved WAV must have its declared format and frame length',()=>{
 const result=goodAudio();
 assert.equal(pcm24ToPcmu8(verifiedPcm24(result,result.transcript)).length,8000);
 const bad={...result,audio:Buffer.from(result.audio)};bad.audio.writeUInt32LE(8000,24);
 assert.throws(()=>verifiedPcm24(bad,result.transcript),/invalid_approved_wave/);
});
