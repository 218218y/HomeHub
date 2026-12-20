import { join } from 'node:path';
import { optional, write } from '../paths.mjs';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';

type Api = Pick<ControlPlane, 'origin'|'home'|'aircareSchedules'|'changeAircareSchedule'|'claimAircareSchedule'|'finishAircareSchedule'>;
type Schedule = {device:string; model:string; name:string; minute:number; days:number; power:boolean; enabled:boolean};
type Row = {value:Schedule|null; revision:number; last:{at:number; outcome:string}|null};
type Receipt = {editId:string;conflict:boolean};
const models = new Set(['zhimi.airp.mb5','zhimi.airp.mb5a']);
const number = (value:unknown, min:number, max:number): value is number =>
  typeof value==='number' && Number.isSafeInteger(value) && value>=min && value<=max;

function schedule(input:unknown):Schedule|null {
  if (input===null) return null;
  const {device,model,name,minute,days,power,enabled} = jsonObject(input);
  if (typeof device!=='string' || !/^[a-f0-9]{8}$/.test(device) || typeof model!=='string' || !models.has(model) ||
      typeof name!=='string' || !name.trim() || [...name].length>64 || /[\x00-\x1f\x7f]/u.test(name) ||
      !number(minute,0,1439) || !number(days,1,127) || typeof power!=='boolean' || typeof enabled!=='boolean') throw new Error('Invalid AirCare schedule');
  return {device,model,name,minute,days,power,enabled};
}
function row(input:unknown):Row {
  const entry=jsonObject(input);
  if (!number(entry.revision,1,0x7fffffff)) throw new Error('Invalid AirCare schedule revision');
  const last=entry.last==null ? null : jsonObject(entry.last);
  if (last && (typeof last.at!=='number' || !Number.isFinite(last.at) || typeof last.outcome!=='string' || !['verified','rejected','unknown'].includes(last.outcome))) throw new Error('Invalid AirCare receipt');
  return {value:schedule(entry.value),revision:entry.revision,last:last as Row['last']};
}
const israel = new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Jerusalem',weekday:'short',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
function due(value:Schedule, serverNow:number) {
  const time=Object.fromEntries(israel.formatToParts(serverNow).map(part=>[part.type,part.value]));
  const day=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(time.weekday ?? '');
  return value.enabled && day>=0 && Boolean(value.days & (1<<day)) &&
    value.minute===Number(time.hour)*60+Number(time.minute) && Number(time.second)<12;
}

type Local = {devices():Promise<unknown>; power(device:string, value:boolean, budgetMs:number):Promise<unknown>};
export function aircareScheduleEndpoint(port:number):Local {
  const origin='http://127.0.0.1:'+port;
  let cookie='';
  async function request(path:string, body?:unknown) {
    if (!cookie) {
      const bootstrap=await fetch(origin+'/',{redirect:'error',signal:AbortSignal.timeout(3000)});
      const header=bootstrap.headers.get('set-cookie')?.split(';')[0];
      await bootstrap.body?.cancel();
      if (!bootstrap.ok || !header?.startsWith('homehub_aircare=')) throw new Error('AirCare session unavailable');
      cookie=header;
    }
    const response=await fetch(origin+path,{method:body===undefined?'GET':'POST',redirect:'error',
      headers:{cookie,origin,'x-aircare-client':'web','content-type':'application/json'},
      ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(body===undefined?3000:35000)});
    if (!response.ok) {await response.body?.cancel(); throw new Error('AirCare request failed');}
    return response.json();
  }
  return {devices:()=>request('/api/devices'),power:(id,value,budgetMs)=>request('/api/devices/'+id+'/command',{field:'power',value,scheduleBudgetMs:budgetMs})};
}

export async function syncAircareSchedules(directory:string,api:Api,local:Local) {
  const file=join(directory,'aircare-schedule-cloud.json');
  const scope=JSON.stringify([api.origin,api.home]);
  const old=jsonObject(await optional(file,{}));
  const processed:Record<string,Receipt>={};
  const acknowledged=old.scope===scope?jsonObject(old.processed):{};
  const receivedAt=performance.now();
  const snapshot=jsonObject(await api.aircareSchedules());
  if (typeof snapshot.serverNow!=='number' || !Number.isFinite(snapshot.serverNow)) throw new Error('AirCare clock unavailable');
  const items:Record<string,Row>={};
  for (const [id,input] of Object.entries(jsonObject(snapshot.items))) {
    if (!isUuid(id)) throw new Error('Invalid AirCare schedule ID');
    items[id]=row(input);
  }
  const edits=jsonObject(await optional(join(directory,'aircare-schedule-edits.json'),{}));
  let writes=0;
  for (const [id,input] of Object.entries(edits)) {
    const edit=jsonObject(input);
    if (!isUuid(id) || !isUuid(edit.editId) || !number(edit.baseRevision,0,0x7fffffff) ||
        (edit.priorEdit!==null && !isUuid(edit.priorEdit))) throw new Error('Invalid AirCare schedule edit');
    const receipt=acknowledged[id] as Receipt|undefined;
    if (receipt?.editId===edit.editId && typeof receipt.conflict==='boolean') {processed[id]=receipt;continue;}
    if (edit.editScope!==scope || writes>=8 || performance.now()-receivedAt>=6000) continue;
    writes++;
    const result=jsonObject(await api.changeAircareSchedule(id,schedule(edit.value),edit.baseRevision,edit.editId,edit.priorEdit));
    if (typeof result.conflict!=='boolean') throw new Error('Invalid AirCare schedule result');
    if (result.row!==null) {
      const replacement=row(result.row);
      items[id]={...replacement,last:items[id]?.last ?? null};
    }
    processed[id]={editId:edit.editId,conflict:result.conflict};
  }
  await write(file,{scope,items,processed,readAt:Date.now()});
  const candidates=Object.entries(items).filter(([,item])=>item.value && due(item.value,snapshot.serverNow as number + performance.now()-receivedAt));
  if (!candidates.length) return;
  const available=jsonObject(await local.devices()).devices;
  if (!Array.isArray(available)) return;
  await Promise.allSettled(candidates.map(async ([id,item])=>{
    const target=item.value!;
    if (!available.some(device=>device?.id===target.device && device.model===target.model &&
        device.availability==='online' && Array.isArray(device.controls) && device.controls.includes('power'))) return;
    const started=performance.now();
    const raw=await api.claimAircareSchedule(id,item.revision,target.device,target.model);
    if (raw===null) return;
    const permit=jsonObject(raw);
    if (!isUuid(permit.permit) || permit.device!==target.device || permit.power!==target.power ||
        !number(permit.remainingMs,1,12000)) throw new Error('Invalid AirCare occurrence permit');
    let outcome='unknown';
    const remaining=Math.floor(permit.remainingMs-(performance.now()-started));
    if (remaining>0) {
      try {
        const result=jsonObject(jsonObject(await local.power(target.device,target.power,remaining)).outcome);
        if (result.state==='verified') outcome='verified';
        else if (result.state==='rejected') outcome='rejected';
      } catch { /* A committed occurrence is never sent twice. */ }
    }
    await api.finishAircareSchedule(permit.permit,outcome);
  }));
}
