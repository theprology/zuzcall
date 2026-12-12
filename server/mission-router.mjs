import {MissionError} from './mission-core.mjs';
export function missionRouter(service){
 let windowStart=Date.now(),mutations=0;
 return async(req,res)=>{
  const json=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  try{
   if(req.method==='GET'&&req.url==='/missions/current'){
    const c=[...service.book.calls.values()].find(c=>c.mode==='phone'&&!['ended','failed'].includes(c.status));
    if(c)c.ownerSeen=Date.now();json(200,{call:c?service.book.snapshot(c):null});return;
   }
   if(req.method==='GET'&&req.url==='/missions/status'){json(200,service.readiness());return;}
   const match=/^\/missions\/([-a-zA-Z0-9]{36})(?:\/(turn|owner|stop|monitor|cancel-code|resume-code))?$/.exec(req.url);
   if(req.method==='GET'&&match&&match[2]==='monitor'){service.monitor(service.book.get(match[1]),req,res);return;}
   if(req.method==='GET'&&match&&!match[2]){const c=service.book.get(match[1]);c.ownerSeen=Date.now();json(200,service.book.snapshot(c));return;}
   if(req.method!=='POST'||match?.[2]==='monitor'||(req.url!=='/missions'&&(!match||!match[2]))){json(404,{error:'Not found'});return;}
   if(!req.headers['content-type']?.startsWith('application/json'))throw new MissionError(415,'Use application/json.');
   if(Date.now()-windowStart>60_000){windowStart=Date.now();mutations=0;}
   if(match?.[2]!=='stop'&&++mutations>30)throw new MissionError(429,'Please wait before another mission action.');
   let size=0;const chunks=[];
   for await(const chunk of req){size+=chunk.length;if(size>48_000)throw new MissionError(413,'Mission is too long.');chunks.push(chunk);}
   let body;try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new MissionError(400,'Invalid JSON.');}
   if(!body||typeof body!=='object'||Array.isArray(body))throw new MissionError(400,'Provide mission details.');
   if(req.url==='/missions'){if(!service.apiKey)throw new MissionError(503,'Voice service setup is required.');json(200,await service.start(body));return;}
   const c=service.book.get(match[1]);
   if(match[2]==='turn'){await service.book.customerTurn(c,body.text);json(200,service.book.snapshot(c));}
   else if(match[2]==='owner')json(200,await service.owner(c,body));
   else if(match[2]==='cancel-code')json(200,await service.cancelCode(c));
   else if(match[2]==='resume-code')json(200,await service.resumeCode(c));
   else json(200,await service.stop(c));
  }catch(e){if(!res.destroyed&&!res.writableEnded)json(e instanceof MissionError?e.status:502,{error:e instanceof MissionError?e.message:'The mission action could not finish. Check its current status before retrying.'});}
 };
}
