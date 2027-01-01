import { test, expect } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { engine } from '../platform/engine.mjs'
import { openStore } from '../desktop/store.cjs'
import { createAssistant } from '../desktop/assistant.cjs'
import { search } from '../desktop/search.mjs'

const run=engine(await Bun.file('target/plumb.wasm').arrayBuffer())

function fixture(shift=0) {
  const canvas=createCanvas(800,480)
  const c=canvas.getContext('2d')
  c.fillStyle='white';c.fillRect(0,0,800,480)
  c.lineWidth=4
  c.strokeRect(60+shift,60,300,300)
  c.strokeRect(460,120,250,170)
  const project=run({action:{op:'sample'}}).project
  project.marks=[]
  project.sheets=project.sheets.slice(0,1)
  Object.assign(project.sheets[0],{width:1600,height:960,scale:.05,asset:'base',name:'Courts'})
  project.notes='Do not attach project notes'
  const userData=mkdtempSync(join(tmpdir(),'plumb-vision-'))
  const store=openStore(join(userData,'plumb.sqlite'))
  const {id,rev}=store.create(project,{base:{src:canvas.toDataURL('image/png'),text:'Do not attach OCR',words:[]}})
  return {userData,store,id,rev,project}
}

test('changing only the raster moves a room in the scaled preview and never mutates the job',async()=>{
  const origins=[]
  for(const shift of [0,50]){
    const {store,id,rev}=fixture(shift)
    const req={op:'trace-rooms',id,rev,sheet:1,bid:0,index:4}
    try{
      const draft=await search({store,run},req)
      expect(draft.project.marks).toHaveLength(2)
      const [large,small]=draft.project.marks
      const left=Math.min(...large.points.map(p=>p.x))
      origins.push(left)
      expect(Math.abs(left-2*(62+shift))).toBeLessThan(4)
      expect(large.condition).toBe(4)
      expect(Math.min(...small.points.map(p=>p.x))).toBeGreaterThan(900)
      expect(draft.summary).toContain('Price before: $0.00')
      expect(store.read(id).rev).toBe(rev)
      expect(store.read(id).project.marks).toHaveLength(0)
      await expect(search({store,run},{...req,index:8})).rejects.toThrow(/area condition/)
      const saved=store.save(id,rev,draft.project)
      await expect(search({store,run},req)).rejects.toThrow(/Stale/)
      await expect(search({store,run},{...req,rev:saved.rev})).rejects.toThrow(/No new/)
    }finally{store.close()}
  }
  expect(origins[1]-origins[0]).toBeCloseTo(100,8)
})

test('a manual strip crossing a room prevents overlapping automatic flooring',async()=>{
  const {store,id,rev,project}=fixture()
  try{
    project.marks=[{...run({action:{op:'sample'}}).project.marks[1],points:[{x:80,y:350},{x:840,y:350},{x:840,y:380},{x:80,y:380}]}]
    const saved=store.save(id,rev,project)
    const draft=await search({store,run},{op:'trace-rooms',id,rev:saved.rev,sheet:1,bid:0,index:4})
    expect(draft.project.marks).toHaveLength(2)
    expect(Math.min(...draft.project.marks[1].points.map(p=>p.x))).toBeGreaterThan(900)
  }finally{store.close()}
})

test('a text adapter cannot trigger image consent or receive a drawing',async()=>{
  const {store,id,rev,userData}=fixture()
  const prompts=[]
  const host=createAssistant({store,run,userData,adapter:'text-only',confirm:async title=>{prompts.push(title);return true}})
  try{
    const p=await host.operate('save-profile',{id:crypto.randomUUID(),profile:{name:'Demo',url:'https://example.com/v1/responses',protocol:'responses',model:'test',api_key:''}})
    await expect(host.operate('send',{id:crypto.randomUUID(),projectId:id,profileId:p.id,rev,sheet:1,bid:0,vision:true,includeContext:true,propose:true,question:'Trace'})).rejects.toThrow('text adapter')
    expect(prompts).toHaveLength(1)
  }finally{host.close();store.close()}
})

test('only explicit whole-sheet approval sends one raster; draft is not saved, images never enter chat history',async()=>{
  const {store,id,rev,userData}=fixture()
  const sent=[],dialogs=[]
  let approved=false,stale=false,invalid=false
  const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
    sent.push(await req.json())
    if(stale)store.save(id,rev,store.read(id).project)
    const point=invalid?{x:2000,y:88}:{x:284,y:324}
    return Response.json({choices:[{message:{content:JSON.stringify({items:[{condition:8,kind:'count',points:[point]}]})}}]})
  }})
  const host=createAssistant({store,run,userData,confirm:async (...args)=>{
    dialogs.push(args)
    return args[0].startsWith('Connect') || approved
  }})
  try{
    const profile=await host.operate('save-profile',{id:crypto.randomUUID(),profile:{name:'Demo',url:`http://127.0.0.1:${server.port}/v1/chat/completions`,protocol:'chat',model:'test-vision',api_key:''}})
    const send=(extra={})=>host.operate('send',{id:crypto.randomUUID(),projectId:id,profileId:profile.id,rev,sheet:1,bid:0,vision:true,includeContext:true,propose:true,question:'Find a door',...extra})
    await expect(send({propose:false})).rejects.toThrow(/drafting/)
    expect(await send()).toBeUndefined()
    expect(sent).toHaveLength(0)
    expect(dialogs.at(-1)[0]).toContain('entire base drawing')
    expect(dialogs.at(-1)[1]).toContain('Courts')
    expect(dialogs.at(-1)[1]).toContain(`127.0.0.1:${server.port}`)
    approved=true
    const draft=await send()
    const image=sent[0].messages.at(-1).content[1].image_url.url
    const png=await loadImage(Buffer.from(image.split(',')[1],'base64'))
    expect([png.width,png.height]).toEqual([800,480])
    expect(JSON.stringify(sent)).not.toMatch(/Do not attach|existing geometry:|Interior doors.*29500/)
    expect(draft.project.marks).toHaveLength(1)
    expect(store.read(id).project.marks).toHaveLength(0)
    expect(JSON.stringify(await host.operate('read',{projectId:id,threadId:draft.thread.id}))).not.toContain('base64')
    await send({threadId:draft.thread.id,vision:false,includeContext:false,propose:false})
    expect(JSON.stringify(sent[1])).not.toContain('image_url')
    invalid=true
    await expect(send()).rejects.toThrow(/sheet bounds/)
    invalid=false;stale=true
    await expect(send()).rejects.toThrow(/project changed/)
    expect(store.read(id).project.marks).toHaveLength(0)
  }finally{host.close();server.stop(true);store.close()}
})
