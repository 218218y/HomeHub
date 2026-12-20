import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncAircareSchedules } from '../../platform/cluster/aircare-schedules.mts';

test('AirCare schedule occurrences use one cloud admission and never replay a lost response', async t=>{
  const dirs=await Promise.all([1,2,3].map(()=>mkdtemp(join(tmpdir(),'hh-aircare-'))));
  t.after(()=>Promise.all(dirs.map(dir=>rm(dir,{recursive:true,force:true}))));
  const id=randomUUID(), home=randomUUID(), origin='https://project.supabase.co';
  const value={device:'12345678',model:'zhimi.airp.mb5',name:'Morning',days:127,minute:480,power:true,enabled:true};
  const rows={};
  const admitted=new Set(), commands=[], finished=[];
  let clock=Date.parse('2026-12-20T06:00:01Z'), lose=false;
  const api={
    origin,home,
    async aircareSchedules(){return {serverNow:clock,items:structuredClone(rows)};},
    async changeAircareSchedule(key,input,expected){
      if ((rows[key]?.revision??0)!==expected) return {conflict:true,row:rows[key]??null};
      rows[key]={value:input,revision:expected+1};return {conflict:false,row:rows[key]};
    },
    async claimAircareSchedule(key,revision,device,model){
      assert.equal(key,id);assert.equal(revision,1);assert.equal(model,value.model);
      if(admitted.has(clock))return null;admitted.add(clock);
      if(lose)throw new Error('lost reply after commit');
      return {permit:randomUUID(),device,power:value.power,remainingMs:11000};
    },
    async finishAircareSchedule(permit,outcome){finished.push({permit,outcome});}
  };
  const local=(ready=true)=>({
    async devices(){return {devices:[{id:value.device, model:value.model,availability:ready?'online':'offline',controls:['power']}]};},
    async power(device,power){commands.push({device,power});return {outcome:{state:'verified'}};}
  });
  await syncAircareSchedules(dirs[0],api,local());
  await writeFile(join(dirs[0],'aircare-schedule-edits.json'),JSON.stringify({[id]:{value,
    editId:randomUUID(),editScope:JSON.stringify([origin,home]),baseRevision:0,priorEdit:null}}));
  await syncAircareSchedules(dirs[0],api,local(false));
  assert.equal(commands.length,0);
  await Promise.all(dirs.slice(1).map(dir=>syncAircareSchedules(dir,api,local())));
  assert.deepEqual(commands,[{device:value.device,power:true}]);
  assert.equal(finished[0].outcome,'verified');
  const remote=JSON.parse(await readFile(join(dirs[2],'aircare-schedule-cloud.json'),'utf8'));
  assert.equal(remote.items[id].value.name,'Morning');
  clock+=86400000;lose=true;
  await syncAircareSchedules(dirs[0],api,local());
  await syncAircareSchedules(dirs[1],api,local());
  assert.equal(commands.length,1);
  clock+=30000;
  await syncAircareSchedules(dirs[2],api,local());
  assert.equal(admitted.size,2);
});
