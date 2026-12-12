import http from 'node:http';
import { readFileSync, realpathSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { renderLive, LIVE_MODEL } from './live-speech.mjs';
import { polishDraft, DRAFT_MODEL } from './drafting.mjs';
import {MissionService} from './mission-live.mjs';
import {GatedMissionService} from './gated-mission-service.mjs';
import {missionRouter} from './mission-router.mjs';

const voices = new Set(['cedar', 'marin']);
function equalSecret(a, b) {
  const aa = Buffer.from(a), bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function sendJSON(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
const error = (res, status, message) => sendJSON(res, status, { error: message });
export function createRelay({ apiKey, appToken, fetchImpl = fetch, render = renderLive,
  draft = polishDraft, missions, maxRequests = 30, windowMs = 60_000, timeoutMs = 65_000 } = {}) {
  if (!appToken || appToken.length < 32 || !/^[\x21-\x7e]+$/.test(appToken)) throw new Error('Configure VOICE_APP_TOKEN with 32+ printable ASCII characters.');
  const missionService=missions??new MissionService({apiKey,fetchImpl});
  const handleMission=missionRouter(missionService);
  let windowStart = Date.now(), requests = 0, inFlight = 0;
  return http.createServer(async (req, res) => {
    // No caller input, transcripts, message content or tokens are logged or persisted.
    if(req.url==='/telnyx/voice/webhook'){
      if(!missionService.transport)return error(res,503,'Controlled calling is not configured');
      await missionService.transport.handleHttpWebhook(req,res);return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      sendJSON(res, 200, { service: 'zeuxvc', status: apiKey ? 'configured' : 'setup_required', voice_model: LIVE_MODEL, draft_model: DRAFT_MODEL });
      return;
    }
    if(req.url==='/missions'||req.url.startsWith('/missions/')){
      if(!equalSecret(req.headers.authorization??'',`Bearer ${appToken}`))return error(res,401,'Unauthorized');
      await handleMission(req,res);return;
    }
    if (req.method !== 'POST' || !['/speech', '/draft'].includes(req.url)) return error(res, 404, 'Not found');
    if (!equalSecret(req.headers.authorization ?? '', `Bearer ${appToken}`)) return error(res, 401, 'Unauthorized');
    if (!apiKey) return error(res, 503, 'OpenAI voice setup is not complete');
    if (!req.headers['content-type']?.startsWith('application/json')) return error(res, 415, 'Use application/json');
    if (Date.now() - windowStart >= windowMs) { windowStart = Date.now(); requests = 0; }
    if (requests >= maxRequests || inFlight >= 2) return error(res, 429, 'Please wait before sending another message');
    requests++; inFlight++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const disconnect = () => { if (!res.writableEnded) controller.abort(); };
    res.on('close', disconnect);
    try {
      let size = 0; const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 48_000) { error(res, 413, 'Message too large'); return; }
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { error(res, 400, 'Invalid JSON'); return; }
      if (!body || typeof body !== 'object' || typeof body.text !== 'string' || !body.text.trim() || [...body.text].length > 2000) {
        error(res, 400, 'Provide 1–2000 characters'); return;
      }
      if (req.url === '/draft') {
        if (typeof body.brief !== 'string' || [...body.brief].length > 4000 || !Array.isArray(body.recent ?? []) ||
            (body.recent ?? []).length > 4 || !(body.recent ?? []).every(x => typeof x === 'string' && [...x].length <= 500)) {
          error(res, 400, 'Provide a brief up to 4,000 characters and up to four recent messages'); return;
        }
        const proposal = await draft({ apiKey, text: body.text, brief: body.brief, recent: body.recent ?? [], signal: controller.signal, fetchImpl });
        if (!res.destroyed && !controller.signal.aborted) sendJSON(res, 200, proposal);
      } else {
        if (!voices.has(body.voice)) { error(res, 400, 'Choose Man or Woman'); return; }
        if (typeof (body.brief ?? '') !== 'string' || [...(body.brief ?? '')].length > 4000) { error(res, 400, 'Provide a brief up to 4,000 characters'); return; }
        const streaming = body.stream === true;
        const onAudio = streaming ? pcm => {
          if (controller.signal.aborted || res.destroyed) throw new Error('cancelled');
          if (!res.headersSent) {
            res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store',
              'X-Accel-Buffering': 'no', 'X-Zeuxvc-Voice-Model': LIVE_MODEL });
            res.write(JSON.stringify({ type: 'start', model: LIVE_MODEL, rate: 24000 }) + '\n');
          }
          res.write(JSON.stringify({ type: 'audio', pcm: pcm.toString('base64') }) + '\n');
          // Permit short transport bursts, but never accumulate an unbounded slow-client queue.
          if (res.writableLength > 256_000) throw new Error('slow_stream');
        } : undefined;
        const result = await render({ apiKey, text: body.text, voice: body.voice, brief: body.brief ?? '', signal: controller.signal, onAudio });
        if (controller.signal.aborted) return;
        if (result.model !== LIVE_MODEL || result.mime !== 'audio/wav' || !result.audio?.length || result.audio.length > 4_000_044) throw new Error('invalid_voice_output');
        if (!res.destroyed) {
          if (streaming) {
            if (!res.headersSent) throw new Error('empty_stream');
            res.end(JSON.stringify({ type: 'end' }) + '\n');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Zeuxvc-Voice-Model': LIVE_MODEL });
          res.end(result.audio);
        }
      }
    } catch {
      if (!res.destroyed && !res.writableEnded) {
        if (res.headersSent) res.end(JSON.stringify({ type: 'error', error: 'Speech stopped. Please try again.' }) + '\n');
        else error(res, controller.signal.aborted ? 504 : 502, req.url === '/draft' ? 'Could not prepare a draft; your original words are unchanged' : 'Speech could not start; please try again');
      }
    } finally {
      clearTimeout(timer); res.off('close', disconnect); inFlight--;
    }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const secret = name => process.env[`${name}_FILE`]
    ? readFileSync(process.env[`${name}_FILE`], 'utf8').trim() : process.env[name];
  const apiKey = secret('OPENAI_API_KEY');
  // Selecting controlled calls is fail-closed: incomplete setup must never
  // silently fall back to a direct model-to-customer SIP connection.
  const gated = process.env.ZEUXVC_GATED_CALLS_ENABLED === 'true';
  const missions = gated ? new GatedMissionService({apiKey,config:{
    enabled:true,
    providerValidated:process.env.ZEUXVC_GATED_PROVIDER_VALIDATED === 'true',
    telnyxApiKey:secret('TELNYX_API_KEY'),
    connectionId:process.env.TELNYX_CONNECTION_ID,
    callerNumber:process.env.ZEUXVC_CALLER_NUMBER,
    publicKey:secret('TELNYX_PUBLIC_KEY'),
    streamBaseUrl:process.env.ZEUXVC_GATED_STREAM_URL,
    webhookUrl:process.env.ZEUXVC_GATED_WEBHOOK_URL,
    journalPath:process.env.ZEUXVC_GATED_CALL_JOURNAL
  }}) : new MissionService({apiKey});
  await missions.recover();
  const server = createRelay({ missions, apiKey: secret('OPENAI_API_KEY'), appToken: secret('VOICE_APP_TOKEN') });
  if(gated){
    const transport=missions.transport;
    server.on('upgrade',(req,socket,head)=>{
      if(!transport?.handleUpgrade(req,socket,head))socket.destroy();
    });
  }
  server.requestTimeout = 75_000; server.headersTimeout = 10_000;
  server.listen(Number(process.env.PORT ?? 8787), process.env.HOST ?? '127.0.0.1', () => console.log('Zeuxvc GPT-Live relay started; content logging disabled.'));
}
