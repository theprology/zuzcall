import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {renderLive,LIVE_MODEL,normalizedWords,trimLeadingSilence} from './live-speech.mjs';
class Socket extends EventEmitter {
 constructor({transcript='Hello.',lateExtra=false,model=LIVE_MODEL}={}){super();this.readyState=1;this.sent=[];this.options={transcript,lateExtra,model};setImmediate(()=>this.emit('open'));}
 event(e){this.emit('message',JSON.stringify(e));}
 send(raw){const e=JSON.parse(raw);this.sent.push(e);
  if(e.type==='session.start')setImmediate(()=>{
   this.event({type:'session.started',session:{model:this.options.model}});
   const pcm=Buffer.alloc(960);for(let i=0;i<pcm.length;i+=2)pcm.writeInt16LE(1000,i);
   this.event({type:'session.output_audio.delta',delta:pcm.toString('base64')});
   this.event({type:'session.output_transcript.delta',delta:this.options.transcript});
  });
  if(e.type==='session.close')setImmediate(()=>{
   if(this.options.lateExtra)this.event({type:'session.output_transcript.delta',delta:' Also your price is five hundred pounds.'});
   this.event({type:'session.closed',usage:{seconds:1}});
  });
 }
 close(){this.readyState=3;}
 terminate(){this.readyState=3;this.terminated=true;}
}
test('remove startup silence while preserving speech, internal pauses and onset margin',()=>{
 const speech=Buffer.alloc(480,0);for(let i=0;i<speech.length;i+=2)speech.writeInt16LE(1000,i);
 const phrase=Buffer.concat([speech,Buffer.alloc(4800),speech]);
 const result=trimLeadingSilence(Buffer.concat([Buffer.alloc(48000),phrase]));
 assert.deepEqual(result,Buffer.concat([Buffer.alloc(960),phrase]));
 assert.deepEqual(trimLeadingSilence(phrase),phrase);
});
test('Live uses the exact model, both voices, no caller input, and a verified WAV',async()=>{
 for(const voice of ['cedar','marin']){
  const socket=new Socket();
  const result=await renderLive({apiKey:'test-key',text:'Hello.',voice,makeSocket:()=>socket,silenceMs:5,timeoutMs:500});
  const start=socket.sent.find(x=>x.type==='session.start');
  assert.equal(start.session.model,LIVE_MODEL);assert.equal(start.session.audio.output.voice,voice);assert.equal(start.session.store,false);
  const input=socket.sent.filter(x=>x.type==='session.input_audio.append');assert.ok(input.length>0);
  assert.ok(input.every(x=>Buffer.from(x.audio,'base64').every(b=>b===0)));
  assert.equal(result.audio.subarray(0,4).toString(),'RIFF');assert.equal(result.model,LIVE_MODEL);
 }
});
test('extra words are never released to the phone',async()=>{
 const socket=new Socket({transcript:'Hello. I can offer a discount.'});
 await assert.rejects(renderLive({apiKey:'test-key',text:'Hello.',voice:'cedar',makeSocket:()=>socket,silenceMs:5,timeoutMs:80}),/timeout/);
 assert.equal(socket.terminated,true);
});
test('late words arriving during finalization still block playback',async()=>{
 const socket=new Socket({lateExtra:true});
 await assert.rejects(renderLive({apiKey:'test-key',text:'Hello.',voice:'cedar',makeSocket:()=>socket,silenceMs:5,timeoutMs:500}),/not_approved/);
});
test('a different model is rejected, not silently substituted',async()=>{
 const socket=new Socket({model:'gpt-realtime-2.1-mini'});
 await assert.rejects(renderLive({apiKey:'test-key',text:'Hello.',voice:'cedar',makeSocket:()=>socket,timeoutMs:500}),/unexpected_voice_model/);
});
test('Stop cancels Live audio before release',async()=>{
 const controller=new AbortController(),socket=new Socket();
 const pending=renderLive({apiKey:'test-key',text:'Hello.',voice:'cedar',makeSocket:()=>socket,signal:controller.signal,silenceMs:100,timeoutMs:500});
 controller.abort();await assert.rejects(pending,/cancelled/);assert.equal(socket.terminated,true);
});
test('word comparison ignores typography but never prices or names',()=>{
 assert.equal(normalizedWords("I'll check."),normalizedWords('I’ll check!'));
 assert.notEqual(normalizedWords('The price is £120.'),normalizedWords('The price is £150.'));
 assert.notEqual(normalizedWords('Hello Jason.'),normalizedWords('Hello John.'));
});
test('streaming releases an approved prefix before whole-clip finalization',async()=>{
 const socket=new Socket();let received=false,finished=false;
 const pending=renderLive({apiKey:'test-key',text:'Hello.',voice:'cedar',makeSocket:()=>socket,silenceMs:80,timeoutMs:500,
  onAudio:pcm=>{assert.ok(pcm.length);assert.equal(finished,false);received=true;}}).then(r=>{finished=true;return r;});
 await new Promise(r=>setTimeout(r,30));assert.equal(received,true);assert.equal(finished,false);await pending;
});
test('streaming holds audio with no transcript and blocks a wrong first phrase',async()=>{
 const socket=new Socket({transcript:'I can give you a discount.'});let frames=0;
 await assert.rejects(renderLive({apiKey:'test-key',text:'Hello.',voice:'marin',makeSocket:()=>socket,silenceMs:5,timeoutMs:500,onAudio:()=>frames++}),/not_approved/);
 assert.equal(frames,0);assert.equal(socket.terminated,true);
});
test('streaming abort drops subsequent audio after Stop or changed words',async()=>{
 const socket=new Socket(),controller=new AbortController();let frames=0;
 const pending=renderLive({apiKey:'test-key',text:'Hello.',voice:'cedar',makeSocket:()=>socket,signal:controller.signal,silenceMs:100,timeoutMs:500,
 onAudio:()=>{frames++;controller.abort();}});
 await assert.rejects(pending,/cancelled/);
 socket.event({type:'session.output_audio.delta',delta:Buffer.alloc(960,1).toString('base64')});
 assert.equal(frames,1);
});
test('streaming detects late additional words and never reports success',async()=>{
 const socket=new Socket({lateExtra:true});let frames=0;
 await assert.rejects(renderLive({apiKey:'test-key',text:'Hello.',voice:'cedar',makeSocket:()=>socket,silenceMs:5,timeoutMs:500,onAudio:()=>frames++}),/not_approved/);
 assert.equal(frames,1); // Already streamed speech cannot be retracted.
});
test('call brief is separate unspoken context while authored words remain the only script',async()=>{
 const socket=new Socket();
 await renderLive({apiKey:'test-key',text:'Hello.',voice:'cedar',brief:'A client has a leaking tap. Price is private.',makeSocket:()=>socket,silenceMs:5,timeoutMs:500});
 const session=socket.sent.find(x=>x.type==='session.start').session;
 assert.equal(session.input[0].role,'user');assert.match(session.input[0].content[0].text,/UNSPOKEN CALL BACKGROUND/);
 assert.match(session.input[1].content[0].text,/<say>Hello\.<\/say>/);
 assert.doesNotMatch(session.input[1].content[0].text,/leaking tap|Price/);
 assert.match(session.instructions,/Never read it aloud/);
});
