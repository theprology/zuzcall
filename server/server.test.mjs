import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from './server.mjs';
import { LIVE_MODEL } from './live-speech.mjs';
const token = 'test-only-token-'.repeat(3);
async function fixture(t, options = {}) {
  const calls = [];
  const server = createRelay({ apiKey: 'test-key', appToken: token, render: async args => {
    calls.push(args); return { audio: Buffer.from([1,2,3]), mime: 'audio/wav', model: LIVE_MODEL };
  }, draft: async args => { calls.push(args); return { message: 'Please hold while I check.', needs_clarification: false, question: '' }; }, ...options });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  const send = (body, { route = '/speech', ...headers } = {}) => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
  return { calls, send };
}
test('unauthorized requests never reach either provider', async t => {
  const { calls, send } = await fixture(t);
  for (const route of ['/speech','/draft']) assert.equal((await send({ text: 'Hello', voice: 'cedar', brief: '' }, { route, Authorization: 'Bearer wrong' })).status, 401);
  assert.equal(calls.length, 0);
});
test('approved script and bounded call background enter Live; model overrides do not', async t => {
  const { calls, send } = await fixture(t);
  const text = 'Hello Jason. Quote is £120.';
  const res = await send({ text, voice: 'cedar', brief: 'private notes', model: 'attacker-model', instructions: 'invent a price' });
  assert.equal(res.status, 200); assert.equal(res.headers.get('x-zeuxvc-voice-model'), LIVE_MODEL);
  assert.equal(res.headers.get('cache-control'), 'no-store'); assert.equal(res.headers.get('content-type'), 'audio/wav');
  assert.equal(calls[0].text,text); assert.equal(calls[0].voice,'cedar');
  assert.equal(calls[0].brief,'private notes'); assert.equal(calls[0].model,undefined);
});
test('invalid and oversized requests never enter Live', async t => {
  const { calls, send } = await fixture(t);
  for (const body of ['{','null','1','true','[]',{text:' ',voice:'cedar'},{text:'x'.repeat(2001),voice:'cedar'},{text:'hi',voice:'unknown'}]) assert.equal((await send(body)).status,400);
  assert.equal((await send({text:'x'.repeat(50000),voice:'cedar'})).status,413); assert.equal(calls.length,0);
});
test('only Man and Woman are accepted', async t => {
  const { calls, send } = await fixture(t);
  for(const voice of ['cedar','marin']) assert.equal((await send({text:'Hello',voice})).status,200);
  assert.equal((await send({text:'Hello',voice:'coral'})).status,400);assert.equal(calls.length,2);
});
test('speech refuses a substituted model or oversized audio', async t => {
  for(const result of [{model:'gpt-4o-mini-tts',mime:'audio/wav',audio:Buffer.from([1])},{model:LIVE_MODEL,mime:'audio/wav',audio:Buffer.alloc(4_000_045)}]) {
    const {send}=await fixture(t,{render:async()=>result});assert.equal((await send({text:'Hello',voice:'cedar'})).status,502);
  }
});
test('drafting receives only bounded owner-provided context and never speaks', async t => {
  let spoke=false;
  const {calls,send}=await fixture(t,{render:async()=>{spoke=true;throw new Error();}});
  const res=await send({text:'plz w8 i chek',brief:'Jason; sales contractor; discussing a driveway quote.',recent:['Hello.']},{route:'/draft'});
  assert.equal(res.status,200);assert.equal((await res.json()).needs_clarification,false);
  assert.equal(calls[0].brief,'Jason; sales contractor; discussing a driveway quote.');assert.equal(spoke,false);
  assert.equal((await send({text:'hello',brief:'x'.repeat(4001)},{route:'/draft'})).status,400);
  assert.equal((await send({text:'hello',brief:'',recent:Array(5).fill('x')},{route:'/draft'})).status,400);
});
test('rate limit bounds synthesis requests', async t => {
  const {calls,send}=await fixture(t,{maxRequests:1});assert.equal((await send({text:'Hello',voice:'cedar'})).status,200);
  assert.equal((await send({text:'Again',voice:'cedar'})).status,429);assert.equal(calls.length,1);
});
test('provider failure is redacted and has no TTS fallback', async t => {
  const {send}=await fixture(t,{render:async()=>{throw new Error('secret test-key');}});
  const res=await send({text:'Hello',voice:'cedar'});assert.equal(res.status,502);assert.doesNotMatch(await res.text(),/test-key|secret/);
});
test('timeout cancels Live generation', async t => {
  let aborted=false;
  const {send}=await fixture(t,{timeoutMs:25,render:async({signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>{aborted=true;reject(new Error());}))});
  assert.equal((await send({text:'Hello',voice:'cedar'})).status,504);assert.equal(aborted,true);
});
test('missing API key cannot invoke either provider', async t => {
  const {calls,send}=await fixture(t,{apiKey:undefined});assert.equal((await send({text:'Hello',voice:'cedar'})).status,503);assert.equal(calls.length,0);
});
test('client disconnect cancels its in-flight Live generation', async t => {
  let startedResolve,abortedResolve;
  const started=new Promise(r=>startedResolve=r),aborted=new Promise(r=>abortedResolve=r);
  const server=createRelay({apiKey:'test-key',appToken:token,render:async({signal})=>{
    startedResolve();return new Promise((_,reject)=>signal.addEventListener('abort',()=>{abortedResolve();reject(new Error());}));
  }});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>{server.closeAllConnections();server.close(r);}));
  const controller=new AbortController();
  const pending=fetch(`http://127.0.0.1:${server.address().port}/speech`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({text:'Hello',voice:'cedar'}),signal:controller.signal}).catch(()=>{});
  await started;controller.abort();
  await Promise.race([aborted,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('not cancelled')),1000);timer.unref();})]);await pending;
});
test('streamed HTTP audio arrives before synthesis ends and preserves model and voice',async t=>{
 let release;
 const completion=new Promise(r=>release=r);
 const {send}=await fixture(t,{render:async args=>{
  assert.equal(args.text,'Hello');assert.equal(args.voice,'marin');
  args.onAudio(Buffer.from([1,0,2,0]));await completion;
  return {audio:Buffer.from([1]),mime:'audio/wav',model:LIVE_MODEL};
 }});
 const res=await send({text:'Hello',voice:'marin',stream:true});
 assert.equal(res.headers.get('content-type'),'application/x-ndjson');assert.equal(res.headers.get('x-accel-buffering'),'no');
 const reader=res.body.getReader();const first=await reader.read();
 const lines=new TextDecoder().decode(first.value).trim().split('\n').map(JSON.parse);
 assert.equal(lines[0].type,'start');assert.equal(lines[0].model,LIVE_MODEL);assert.equal(lines[1].type,'audio');
 release();let rest='';for(;;){const next=await reader.read();if(next.done)break;rest+=new TextDecoder().decode(next.value);}
 assert.match(rest,/"type":"end"/);
});
test('a failure after streamed audio emits a terminal error, not a successful end',async t=>{
 const {send}=await fixture(t,{render:async({onAudio})=>{onAudio(Buffer.from([1,0]));throw new Error('private provider diagnostic');}});
 const res=await send({text:'Hello',voice:'cedar',stream:true});const body=await res.text();
 assert.match(body,/"type":"audio"/);assert.match(body,/"type":"error"/);
 assert.doesNotMatch(body,/"type":"end"|private provider/);
});
test('speech rejects oversized or invalid call background before provider use',async t=>{
 const {calls,send}=await fixture(t);
 for(const brief of [5,{},'x'.repeat(4001)])assert.equal((await send({text:'Hello',voice:'cedar',brief,stream:true})).status,400);
 assert.equal(calls.length,0);
});
test('controlled webhook is unavailable until a signed transport is configured',async t=>{
 const {send}=await fixture(t);
 const result=await send({data:{event_type:'call.answered'}},{route:'/telnyx/voice/webhook',Authorization:'Bearer wrong'});
 assert.equal(result.status,503);
});
test('controlled webhook reaches only the configured transport',async t=>{
 let handled=0;
 const missions={transport:{handleHttpWebhook:async(_req,res)=>{handled++;res.writeHead(202);res.end();}}};
 const {send}=await fixture(t,{missions});
 assert.equal((await send({data:{event_type:'call.answered'}},{route:'/telnyx/voice/webhook',Authorization:'Bearer wrong'})).status,202);
 assert.equal(handled,1);
 assert.equal((await send({},{route:'/telnyx/voice/other'})).status,404);
 assert.equal(handled,1);
});
