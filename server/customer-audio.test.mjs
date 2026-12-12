import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CustomerTurnSegmenter,decodePcmu,wav8k,transcribeCustomer} from './customer-audio.mjs';

const voice=Buffer.alloc(160,0x80);
const quiet=Buffer.alloc(160,0xff);
function feed(segmenter,frame,count){for(let i=0;i<count;i++)segmenter.pushPcmuFrame(frame);}

test('PCMU is decoded to signed 8 kHz PCM and wrapped in a bounded WAV',()=>{
 const pcm=decodePcmu(Buffer.from([0xff,0x7f,0x80,0x00]));
 assert.equal(pcm.readInt16LE(0),0);
 assert.equal(pcm.readInt16LE(2),0);
 assert.ok(pcm.readInt16LE(4)>10000);
 assert.ok(pcm.readInt16LE(6)<-10000);
 const wave=wav8k(pcm);
 assert.equal(wave.toString('ascii',0,4),'RIFF');
 assert.equal(wave.readUInt32LE(24),8000);
 assert.equal(wave.readUInt32LE(40),pcm.length);
 assert.throws(()=>wav8k(Buffer.alloc(1_000_000)),/invalid_customer_audio/);
});

test('bounded customer speech is transcribed once after silence and passed to the mission callback',async()=>{
 const turns=[],sent=[];
 const segmenter=new CustomerTurnSegmenter({
  transcribe:async({pcm})=>{sent.push(Buffer.from(pcm));return 'Could you explain the service?';},
  onTurn:turn=>turns.push(turn),endSilenceMs:300
 });
 feed(segmenter,quiet,3);feed(segmenter,voice,12);feed(segmenter,quiet,16);
 await segmenter.drain();
 assert.deepEqual(turns.map(turn=>turn.kind),['transcript']);
 assert.equal(turns[0].text,'Could you explain the service?');
 assert.equal(sent.length,1);
 assert.ok(sent[0].length<15_000);
 segmenter.close();
});

test('private code readback detects completion without buffering or transcribing the code audio',async()=>{
 const turns=[];let transcriptionCalls=0;
 const segmenter=new CustomerTurnSegmenter({
  transcribe:async()=>{transcriptionCalls++;return 'secret code';},
  onTurn:turn=>turns.push(turn),endSilenceMs:300
 });
 segmenter.setPrivateReadbackMode(true);
 feed(segmenter,voice,12);feed(segmenter,quiet,16);
 await segmenter.drain();
 assert.equal(transcriptionCalls,0);
 assert.deepEqual(turns.map(turn=>turn.kind),['private_readback']);
 assert.equal(Object.hasOwn(turns[0],'text'),false);
 assert.deepEqual(segmenter.current,[]);
 segmenter.close();
});

test('changing into private readback clears a partially captured normal utterance',async()=>{
 const turns=[];let sends=0;
 const segmenter=new CustomerTurnSegmenter({transcribe:async()=>{sends++;return 'ordinary question';},onTurn:turn=>turns.push(turn),endSilenceMs:300});
 feed(segmenter,voice,5);
 segmenter.setPrivateReadbackMode(true);
 feed(segmenter,voice,12);feed(segmenter,quiet,16);
 await segmenter.drain();
 assert.equal(sends,0);
 assert.deepEqual(turns.map(turn=>turn.kind),['private_readback']);
 segmenter.close();
});

test('a call-state predicate suppresses transcription and ignores the outbound AI track',async()=>{
 let awaitingSupportCode=true,transcriptionCalls=0;
 const turns=[];
 const segmenter=new CustomerTurnSegmenter({
  isPrivateReadback:()=>awaitingSupportCode,
  transcribe:async()=>{transcriptionCalls++;return 'What is the next step?';},
  onTurn:turn=>turns.push(turn),endSilenceMs:300
 });
 feed({pushPcmuFrame:frame=>segmenter.acceptTelnyxFrame({track:'outbound',audio:frame})},voice,12);
 assert.deepEqual(segmenter.current,[]);
 feed(segmenter,voice,12);feed(segmenter,quiet,16);
 await segmenter.drain();
 awaitingSupportCode=false;
 feed(segmenter,voice,12);feed(segmenter,quiet,16);
 await segmenter.drain();
 assert.deepEqual(turns.map(turn=>turn.kind),['private_readback','transcript']);
 assert.equal(transcriptionCalls,1);
 segmenter.close();
});

test('supervisor cancel mid-readback keeps the remainder private until silence, then resumes ordinary transcription',async()=>{
 const turns=[];let transcriptionCalls=0;
 const segmenter=new CustomerTurnSegmenter({
  transcribe:async()=>{transcriptionCalls++;return 'Can we discuss the repair?';},
  onTurn:turn=>turns.push(turn),endSilenceMs:300
 });
 segmenter.setPrivateReadbackMode(true);
 feed(segmenter,voice,12);
 segmenter.holdPrivateUntilSilence();
 segmenter.setPrivateReadbackMode(false);
 feed(segmenter,voice,12);
 feed(segmenter,quiet,14);
 assert.equal(segmenter.activePrivate,true);
 assert.equal(transcriptionCalls,0);
 feed(segmenter,quiet,2);
 await segmenter.drain();
 assert.equal(segmenter.activePrivate,false);
 assert.deepEqual(turns.map(turn=>turn.kind),['private_readback']);
 assert.equal(Object.hasOwn(turns[0],'text'),false);
 feed(segmenter,voice,12);feed(segmenter,quiet,16);
 await segmenter.drain();
 assert.deepEqual(turns.map(turn=>turn.kind),['private_readback','transcript']);
 assert.equal(transcriptionCalls,1);
 segmenter.close();
});

test('predicate leaving private mode mid-utterance cannot send its trailing audio to transcription',async()=>{
 let privateMode=true,transcriptionCalls=0;
 const turns=[];
 const segmenter=new CustomerTurnSegmenter({
  isPrivateReadback:()=>privateMode,
  transcribe:async()=>{transcriptionCalls++;return 'Ordinary follow-up';},
  onTurn:turn=>turns.push(turn),endSilenceMs:300
 });
 feed(segmenter,voice,12);
 privateMode=false;
 feed(segmenter,voice,12);feed(segmenter,quiet,16);
 await segmenter.drain();
 assert.equal(transcriptionCalls,0);
 assert.deepEqual(turns.map(turn=>turn.kind),['private_readback']);
 feed(segmenter,voice,12);feed(segmenter,quiet,16);
 await segmenter.drain();
 assert.equal(transcriptionCalls,1);
 assert.deepEqual(turns.map(turn=>turn.kind),['private_readback','transcript']);
 segmenter.close();
});

test('entering private readback discards a normal transcript still in flight',async()=>{
 let release,startedResolve;const started=new Promise(resolve=>startedResolve=resolve);
 const turns=[];
 const segmenter=new CustomerTurnSegmenter({
  transcribe:()=>new Promise(resolve=>{release=resolve;startedResolve();}),
  onTurn:turn=>turns.push(turn),endSilenceMs:300
 });
 feed(segmenter,voice,12);feed(segmenter,quiet,16);
 await started;
 segmenter.setPrivateReadbackMode(true);
 release('The old transcript must be dropped.');
 await segmenter.drain();
 assert.deepEqual(turns,[]);
 segmenter.close();
});

test('transcription uses the current gpt-transcribe multipart API without storing audio locally',async()=>{
 let observed;
 const text=await transcribeCustomer({apiKey:'test-key',pcm:decodePcmu(voice),fetchImpl:async(url,options)=>{
  observed={url,options};return new Response(JSON.stringify({text:'Hello there.'}),{status:200,headers:{'Content-Type':'application/json'}});
 }});
 assert.equal(text,'Hello there.');
 assert.equal(observed.url,'https://api.openai.com/v1/audio/transcriptions');
 assert.equal(observed.options.headers.Authorization,'Bearer test-key');
 assert.equal(observed.options.body.get('model'),'gpt-transcribe');
 assert.equal(observed.options.body.get('response_format'),'json');
 assert.equal(observed.options.body.get('file').name,'customer.wav');
 assert.equal(observed.options.headers['Content-Type'],undefined);
});

test('transcription failure stops the segmenter without a guessed customer turn',async()=>{
 const turns=[],errors=[];
 const segmenter=new CustomerTurnSegmenter({transcribe:async()=>{throw new Error('provider details');},onTurn:turn=>turns.push(turn),onError:code=>errors.push(code),endSilenceMs:300});
 feed(segmenter,voice,12);feed(segmenter,quiet,16);
 await segmenter.drain();
 assert.deepEqual(turns,[]);
 assert.deepEqual(errors,['customer_transcription_failed']);
 assert.equal(segmenter.closed,true);
});
