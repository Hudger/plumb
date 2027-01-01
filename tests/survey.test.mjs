import { expect, test } from 'bun:test'
import { engine } from '../platform/engine.mjs'
import { courtyard } from './fixtures/courtyard.mjs'
import { survey } from '../desktop/survey.mjs'
import { createAssistant } from '../desktop/assistant.cjs'
import { openStore } from '../desktop/store.cjs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const run=engine(await Bun.file('target/plumb.wasm').arrayBuffer())
const bundle=courtyard()
const answer=items=>JSON.stringify({items,issues:[]})
const tree={kind:'count',condition:'Tree',points:[{x:100,y:210}]}
function fixture() {
  const record={rev:1,project:structuredClone(bundle.project)}
  const controller=new AbortController()
  const sent=[],steps=[],assets=[],consents=[]
  let revision=1
  const input={
    record,run,signal:controller.signal,
    store:{read:()=>({rev:revision}),asset:(_,key)=>{assets.push(key);return bundle.assets[key]}},
    profile:{model:'test',name:'Test',url:'https://example.invalid/test'},
    params:{projectId:'project',bid:0,range:'2',question:bundle.question,propose:true,vision:true,includeContext:true},
    guard:()=>controller.signal.throwIfAborted(),
    progress:stage=>steps.push(stage),
    confirm:async (title,detail)=>{consents.push({title,detail});return true},
    request:async data=>{sent.push(data);return {text:sent.length===1?answer([tree]):'{"accept":true}'}}
  }
  return {record,controller,input,sent,steps,assets,consents,stale:()=>{revision++}}
}

test('unmarked floor plan provides opening centers and cabinet fronts independently of labels',async()=>{
  const {input,sent}=fixture()
  const sample=run({action:{op:'sample'}}).project
  const project={...sample,marks:[],conditions:[],sheets:[sample.sheets[0]]}
  const store=openStore(join(mkdtempSync(join(tmpdir(),'plumb-floor-')),'test.sqlite'))
  try {
    const record=store.create(project)
    const params={...input.params,projectId:record.id,bid:0,range:'1',question:'Count interior swing doors and measure cabinets.'}
    input.request=async data=>{
      sent.push(data)
      return {text:sent.length===1?'{"items":[],"issues":["Check openings"]}':'{"accept":true}'}
    }
    await survey({...input,params,store,record})
    const refs=sent[0].context
    const gaps=[...refs.matchAll(/gap center \((\d+),(\d+)\)/g)]
    for (const [x,y] of [[416,257],[467,306],[416,371],[536,217],[536,359],[569,394]]) {
      expect(gaps.some(([,a,b])=>Math.hypot(a-x,b-y)<=2)).toBe(true)
    }
    expect(refs).toContain('H y=216 x=270..384')
    expect(refs).toContain('V x=296 y=216..307')
    expect(store.read(record.id).project.marks).toHaveLength(0)
  } finally {store.close()}
})

test('a single approved range never sends unrelated artwork, notes, rates or history',async()=>{
  const {record,input,sent,steps,assets,consents}=fixture()
  record.project.notes='PRIVATE-NOTES'
  record.project.conditions[0].material=123456
  record.project.sheets[0].name='NOT_SELECTED'
  record.project.sheets[1].id=31
  record.project.next=32
  const draft=await survey(input)
  expect(assets).toEqual([record.project.sheets[1].asset])
  expect(consents).toHaveLength(1)
  expect(consents[0].detail).toContain('L102')
  expect(consents[0].detail).not.toContain('NOT_SELECTED')
  expect(sent).toHaveLength(2)
  for (const data of sent) {
    expect(data.image).toStartWith('data:image/png;base64,')
    expect(data.messages).toEqual([{role:'user',text:bundle.question}])
    expect(data.context).not.toMatch(/PRIVATE-NOTES|123456|NOT_SELECTED|Price after|\$/)
    expect(data.context).toContain('Detected coordinate references')
  }
  expect(sent[1].context).toContain('1 ea')
  expect(steps).toContain('Checking sheet 1/1…')
  expect(draft.project.marks[0].sheet).toBe(31)
  expect(record.project.marks).toHaveLength(0)
})

test('Blood selects twelve independent max-effort pages; only IO crosses the model boundary',async()=>{
  const {input,record,sent,consents}=fixture()
  const original=record.project.sheets[0]
  input.profile={name:'ChatGPT',model:'gpt-6-luna',protocol:'codex',url:''}
  record.project.sheets=Array.from({length:13},(_,i)=>({...original,id:31+i,name:'Drawing '+(i+1)}))
  record.project.next=44
  input.params.range='1-13'
  await expect(survey(input)).rejects.toThrow('1–12')
  expect(consents).toHaveLength(0)
  input.params.range='1-12'
  input.request=async data=>{
    const i=Math.floor(sent.length/2)
    const check=sent.length%2===1
    sent.push(data)
    return {text:check?'{"accept":true}':answer([{...tree,area:`label-for-${i+1}.`}])}
  }
  const draft=await survey(input)
  expect(draft.receipt.calls).toBe(24)
  expect(draft.project.marks.map(m=>m.sheet)).toEqual(Array.from({length:12},(_,i)=>31+i))
  expect(consents[0].detail).toContain('Up to 36 model requests')
  expect(consents[0].detail).not.toContain('Drawing 13')
  for (const [i,data] of sent.entries()) {
    expect(Object.keys(data).sort()).toEqual(['context','effort','image','messages'])
    expect(data.effort).toBe('max')
    if(i>1) expect(data.context).not.toContain('label-for-1.')
  }
  expect(record.project.marks).toHaveLength(0)
})

test('measure, repair invalid output and audit a corrected proposal without trusting model pricing',async()=>{
  const {input,sent,steps}=fixture()
  const sequence=[answer([{...tree,material:123}]),answer([tree]),answer([{...tree,points:[...tree.points,{x:25,y:55}]}])]
  input.request=async data=>{sent.push(data);return {text:sequence.shift()}}
  const draft=await survey(input)
  expect(steps).toContain('Repairing sheet 1/1…')
  expect(sent[1].context).toContain('Local validation')
  expect(draft.calls).toBe(3)
  expect(draft.project.marks).toHaveLength(2)
  expect(draft.summary).toContain('$300.00')
})

test('a shared room edge prompts the checker and remains visible after an unqualified acceptance',async()=>{
  const region=(area,top,bottom)=>({kind:'area',condition:'Carpet',area,
    points:[{x:544,y:top},{x:690,y:top},{x:690,y:bottom},{x:544,y:bottom}]})
  const original=answer([region('Study',190,287),region('Bedroom',287,397)])
  const fixed=answer([region('Study',190,286),region('Bedroom',294,394)])
  for (const check of ['{"accept":true}',fixed]) {
    const {input,sent,record}=fixture()
    record.project.sheets[1].scale=0.1
    input.request=async data=>{sent.push(data);return {text:sent.length===1?original:check}}
    const draft=await survey(input)
    expect(sent[1].context).toContain('Study and Bedroom share an edge')
    if (check===fixed) {
      expect(draft.notes).toBe('')
      expect(draft.summary).toContain('286.16 ft²')
    } else {
      expect(draft.notes).toContain('Sheet 2 · Local check: Study and Bedroom')
      expect(draft.summary).toContain('302.22 ft²')
      expect(draft.summary).toContain('check both inside faces')
    }
    expect(record.project.marks).toHaveLength(0)
  }
})

test('one malformed check may be retried against the original draft and readings',async()=>{
  const {input,sent}=fixture()
  const sequence=[answer([tree]),answer([{...tree,material:250}]),answer([{...tree,points:[{x:101,y:209}]}])]
  input.request=async data=>{sent.push(data);return {text:sequence.shift()}}
  const draft=await survey(input)
  expect(sent[2].context).toContain('CHECK PASS')
  expect(sent[2].context).toContain('1 ea')
  expect(sent[2].context).toContain('Local validation')
  expect(draft.project.marks[0].points[0].x).toBe(101)
  expect(draft.calls).toBe(3)
})

test('two invalid measurements stop without billing for an uncheckable third',async()=>{
  const {input,sent}=fixture()
  const sequence=['not valid','{"accept":true}',answer([tree])]
  input.request=async data=>{sent.push(data);return {text:sequence.shift()}}
  await expect(survey(input)).rejects.toThrow('could not be checked')
  expect(sent).toHaveLength(2)
})

test('repair incompatible new condition kinds without disclosing the first sheet',async()=>{
  const {input,sent}=fixture()
  input.params.range='1-2'
  const drain={...tree,condition:'Drain',area:'PRIVATE FIRST LOCATION'}
  const pipe={kind:'line',condition:'drain',points:[{x:42,y:42},{x:82,y:42}]}
  const sequence=[answer([drain]),'{"accept":true}',answer([pipe]),answer([{...pipe,condition:'Drain pipe'}]),'{"accept":true}']
  input.request=async data=>{sent.push(data);return {text:sequence.shift()}}
  const draft=await survey(input)
  expect(sent[3].context).toContain('kind-specific')
  for (const data of sent.slice(2)) expect(data.context).not.toMatch(/PRIVATE FIRST LOCATION|1 ea|Price after/)
  expect(draft.project.conditions.slice(-2).map(c=>c.name)).toEqual(['Drain','Drain pipe'])
  expect(draft.project.marks).toHaveLength(2)
  expect(draft.calls).toBe(5)
})

test('combined mark cap stops the batch before an unnecessary check or repair',async()=>{
  const {input,sent,record}=fixture()
  input.params.range='1-2'
  const group=answer([{...tree,points:Array.from({length:251},(_,i)=>({x:200+i,y:100}))}])
  const sequence=[group,'{"accept":true}',group]
  input.request=async data=>{sent.push(data);return {text:sequence.shift()}}
  await expect(survey(input)).rejects.toThrow(/500 marks/)
  expect(sent).toHaveLength(3)
  expect(record.project.marks).toHaveLength(0)
})

test('a bad second sheet cannot publish the first, switch scope or retry endlessly',async()=>{
  const {input,sent,record}=fixture()
  input.params.range='1-2'
  input.request=async data=>{
    sent.push(data)
    return {text:sent.length===1?answer([tree]):sent.length===2?'{"accept":true}':JSON.stringify({sheet:1,items:[tree]})}
  }
  await expect(survey(input)).rejects.toThrow(/Sheet 2/)
  expect(sent).toHaveLength(4)
  expect(record.project.marks).toHaveLength(0)
})

test('preflight and cancellation prevent loading or sending drawings',async()=>{
  for (const failure of ['unverified','range','decline','stale','locked']) {
    const {input,assets,sent,record,stale}=fixture()
    if (failure==='range') input.params.range='1-3'
    if (failure==='unverified') record.project.sheets[1].verified=false
    if (failure==='locked') record.project.locked=true
    if (failure==='stale') input.confirm=async()=>{stale();return true}
    if (failure==='decline') {
      input.confirm=async()=>false
      expect(await survey(input)).toBeUndefined()
    } else await expect(survey(input)).rejects.toThrow()
    expect(assets).toHaveLength(0)
    expect(sent).toHaveLength(0)
  }
})

test('a timed-out check stops the whole batch without an automatic retry',async()=>{
  const {input,sent,record}=fixture()
  input.params.range='1-2'
  input.request=async data=>{
    sent.push(data)
    if (sent.length===1) return {text:answer([tree])}
    throw Object.assign(Error('provider diagnostic'),{code:'CODEX_TIMEOUT'})
  }
  await expect(survey(input)).rejects.toThrow(/Sheet 1: the model timed out.*No retry/)
  expect(sent).toHaveLength(2)
  expect(record.project.marks).toHaveLength(0)
})

test('a cancellation or changed revision between passes blocks audit and persistence',async()=>{
  for (const cancel of [true,false]) {
    const {input,controller,stale,sent,record}=fixture()
    input.request=async data=>{
      sent.push(data)
      if(cancel)controller.abort()
      else stale()
      return {text:answer([tree])}
    }
    await expect(survey(input)).rejects.toThrow()
    expect(sent).toHaveLength(1)
    expect(record.project.marks).toHaveLength(0)
  }
})

test('empty or ambiguous scope reports an issue, not a fabricated takeoff',async()=>{
  const {input}=fixture()
  let checked=false
  input.request=async()=>{
    if(checked)return {text:'{"accept":true}'}
    checked=true
    return {text:'{"items":[],"issues":["Tree legend is unreadable"]}'}
  }
  const draft=await survey(input)
  expect(draft.project.marks).toHaveLength(0)
  expect(draft.summary).toContain('Tree legend is unreadable')
})

test('provider transport never gets old conversation, local receipts or a rate in a full takeoff',async()=>{
  const {input,record}=fixture()
  const sent=[]
  const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req) {
    sent.push(await req.json())
    return Response.json({choices:[{message:{content:sent.length===1?'Private answer':sent.length===2?answer([tree]):'{"accept":true}'}}]})
  }})
  const assistant=createAssistant({userData:mkdtempSync(join(tmpdir(),'plumb-run-')),run,store:{...input.store,read:()=>record},confirm:async()=>true})
  const call=(op,params)=>assistant.operate(op,{id:randomUUID(),projectId:'fixture',...params})
  try {
    const profile=await call('save-profile',{profile:{protocol:'chat',name:'direct',url:`http://127.0.0.1:${server.port}/v1/chat/completions`,model:'test'}})
    const base={profileId:profile.id,sheet:1,rev:1,bid:0}
    const first=await call('send',{...base,question:'Private question'})
    const surveyParams={...base,threadId:first.thread.id,question:bundle.question,full:true,range:'1',vision:true,propose:true,includeContext:true}
    await expect(call('send',{...surveyParams,vision:false})).rejects.toThrow('allow drawing review')
    const result=await call('send',surveyParams)
    expect(sent).toHaveLength(3)
    for (const payload of sent.slice(1)) {
      expect(JSON.stringify(payload.messages.slice(0,-1))).not.toMatch(/Private question|Private answer|receipt|Price after/)
      expect(payload.messages.at(-1).content[1].image_url.url).toStartWith('data:image/png;base64,')
    }
    const reopened=await call('read',{threadId:first.thread.id})
    expect(reopened.messages[3].receipt).toEqual({mode:'survey',model:'test',pages:[1],calls:2,rev:1,sheet:0,historyCount:0})
    expect(JSON.stringify(reopened.messages)).not.toContain('base64')
    expect(result.project.marks.length).toBe(1)
    expect(record.project.marks.length).toBe(0)
    const followUp=await call('send',{...base,threadId:first.thread.id,question:'New question'})
    expect(followUp.historyCount).toBe(0)
    expect(JSON.stringify(sent[3].messages)).not.toMatch(/Private question|Price after|150\.00/)
  } finally {assistant.close();server.stop(true)}
})
