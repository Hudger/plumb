import {mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
const args=process.argv.slice(2)
const qa=args.includes('--qa')
const env={...process.env,PLUMB_BUN:process.execPath}
let surveyPass=0
if(qa){
  mkdirSync('target/qa',{recursive:true})
  // An empty calibrated job: no vector outlines, OCR or saved measurements.
  const {createCanvas}=await import('@napi-rs/canvas')
  const {engine}=await import('../platform/engine.mjs')
  const run=engine(await Bun.file('target/plumb.wasm').arrayBuffer())
  const project=run({action:{op:'sample'}}).project
  project.name='Garden studio'
  project.marks=[]
  project.sheets=project.sheets.slice(0,1)
  Object.assign(project.sheets[0],{asset:'rooms',name:'A101 · Floor finishes',width:1600,height:960,scale:.025})
  const canvas=createCanvas(1600,960)
  const c=canvas.getContext('2d')
  c.fillStyle='white';c.fillRect(0,0,1600,960)
  c.strokeStyle='#252229';c.lineWidth=12
  c.beginPath();c.moveTo(220,140);c.lineTo(820,140);c.lineTo(820,540);c.lineTo(640,540)
  c.lineTo(640,820);c.lineTo(220,820);c.closePath();c.stroke()
  c.strokeRect(820,140,550,400)
  env.PLUMB_QA_ROOMS=resolve('target/qa/rooms.plumb')
  await Bun.write(env.PLUMB_QA_ROOMS,JSON.stringify({format:'plumb/1',project,assets:{rooms:{src:canvas.toDataURL('image/png'),text:'',words:[]}}}))
  const {courtyard}=await import('../tests/fixtures/courtyard.mjs')
  const job=courtyard()
  env.PLUMB_QA_COURT=resolve('target/qa/courtyard.plumb')
  await Bun.write(env.PLUMB_QA_COURT,JSON.stringify({format:'plumb/1',project:job.project,assets:job.assets}))
  // Never invoke a user-configured assistant in the disposable desktop test.
  delete env.PLUMB_CHAT
}
// Disposable protocol fixture: no account, model service or plan leaves the machine.
const endpoint=qa?Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
  if(request.method!=='POST'||new URL(request.url).pathname!=='/v1/chat/completions')return new Response('',{status:404})
  const wire=await request.json()
  if(wire.model!=='local-qa')return new Response('',{status:400})
  if(JSON.stringify(wire.messages.at(-1)).includes('Measure paving, edging and trees')) {
    if (!wire.messages.at(-1).content?.[1]?.image_url?.url?.startsWith('data:image/png;base64,')) return new Response('',{status:400})
    const check=JSON.stringify(wire.messages).includes('CHECK PASS')
    if (check!==Boolean(surveyPass%2) || surveyPass>=4) return new Response('',{status:400})
    const first=surveyPass++<2
    const pts=arr=>arr.map(([x,y])=>({x,y}))
    const items=[
      {kind:'area',condition:'Paving',points:pts(first?[[330,235],[930,235],[930,475],[670,475],[670,635],[330,635]]:[[300,240],[980,240],[980,640],[720,640],[720,520],[480,520],[480,640],[300,640]]),
        holes:first?[pts([[560,325],[760,325],[760,425],[560,425]])]:[]},
      {kind:'line',condition:'Edging',points:pts(first?[[230,705],[680,705],[680,745],[1070,745]]:[[230,705],[540,705],[540,735],[830,735],[830,765],[1090,765]])},
      {kind:'count',condition:'Tree',points:pts(first?[[990,170],[1090,300],[1110,500],[1080,690],[250,650]]:[[600,580],[1065,205],[1065,385],[1065,565],[225,575]])}
    ]
    return Response.json({choices:[{message:{content:JSON.stringify(check?{accept:true}:{items,issues:[]})}}]})
  }
  const draft=JSON.stringify(wire.messages).includes('Draft a door')
  if(draft && !wire.messages.at(-1).content?.[1]?.image_url?.url?.startsWith('data:image/png;base64,'))return new Response('',{status:400})
  const labor=JSON.stringify(wire.messages.at(-1)).includes('labor on the waste')
  const content=draft?JSON.stringify({items:[{kind:'count',condition:8,points:[{x:585,y:402}]}]})
    :labor?'No. Labor applies to the installed area only.\n\n480.8 ft² × $3.10/ft² = $1,490.48\n\nThe extra 38.46 ft² affects material cost, not labor.'
    :'Order 519.26 ft² of white oak before rounding up to full cartons. That includes 8% waste on the 480.8 ft² shown on the plan.'
  return Response.json({id:'fixture',object:'chat.completion',model:wire.model,choices:[{index:0,message:{role:'assistant',content},finish_reason:'stop'}],usage:{prompt_tokens:30,completion_tokens:20,total_tokens:50}})
}}):null
const bin=resolve('target',process.platform==='win32'?'Plumb.exe':'Plumb')
const app=Bun.spawn([bin,...args],{stdin:'inherit',stdout:'inherit',stderr:'inherit',env:{...env,PLUMB_QA_PORT:String(endpoint?.port||0)}})
try {process.exitCode=await app.exited} finally {endpoint?.stop(true)}
