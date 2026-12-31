import {mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
const args=process.argv.slice(2)
const qa=args.includes('--qa')
if(qa)mkdirSync('target/qa',{recursive:true})
// Disposable protocol fixture: no account, model service or plan leaves the machine.
const endpoint=qa?Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
  if(request.method!=='POST'||new URL(request.url).pathname!=='/v1/chat/completions')return new Response('',{status:404})
  const wire=await request.json()
  if(wire.model!=='local-qa')return new Response('',{status:400})
  const draft=JSON.stringify(wire.messages).includes('Draft a door')
  const content=draft?JSON.stringify({items:[{kind:'count',condition:8,points:[{x:585,y:402}]}]}):'The oak covers 480.8 ft². With 8% waste, order 519.26 ft² before rounding to full cartons. Labor is still based on the installed area.'
  return Response.json({id:'fixture',object:'chat.completion',model:wire.model,choices:[{index:0,message:{role:'assistant',content},finish_reason:'stop'}],usage:{prompt_tokens:30,completion_tokens:20,total_tokens:50}})
}}):null
const bin=resolve('target',process.platform==='win32'?'Plumb.exe':'Plumb')
const app=Bun.spawn([bin,...args],{stdin:'inherit',stdout:'inherit',stderr:'inherit',env:{...process.env,PLUMB_BUN:process.execPath,PLUMB_QA_PORT:String(endpoint?.port||0)}})
try {process.exitCode=await app.exited} finally {endpoint?.stop(true)}
