import {engine} from './engine.mjs'
import {decodePlans} from './import.mjs'
import {bindCanvas} from './canvas.mjs'
import {scanSheet,reviewSymbols} from './symbols.mjs'
import {scopeSections} from './scope.mjs'

const $ = selector => document.querySelector(selector)
const db = window.plumb
const modal = $('#modal'), root = $('#root')
let run, record, output, view, canvas, controller, progress, guide
let busy = false, ticket = 0, points = [], undo = [], redo = [], search = []
let assembly=[], candidates=[]
const maxBundleBytes=225*1024*1024
const cameras = new Map(), cache = new Map()
const esc = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;')
const button = (action,label,icon='',id=0) => `<button type="button" data-action="${action}" data-id="${esc(id)}"><i class="glyph" data-icon="${icon}"></i>${esc(label)}</button>`
const list = rows => `<div class="list">${rows.map(row=>button(...row)).join('')}</div>`
const p = () => record.project
const mark = () => p().marks.find(m=>m.id===view.selected)
const page = () => p().sheets.find(s=>s.id===view.sheet)
const shapes = ['line','area','count','attachment']
const icons = PLUMB_ICONS
function decorate(node){
  for(const el of node.querySelectorAll('.glyph[data-icon]')){
    const path = icons[el.dataset.icon]
    if(typeof path==='string') el.innerHTML=`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`
  }
}
let timer
function notify(message){
  if(modal.open){
    let el=modal.querySelector('.error')
    if(!el){el=document.createElement('div');el.className='error';el.role='alert';modal.prepend(el)}
    el.textContent=message
    modal.scrollTop=0
    return
  }
  const toast=$('#toast')
  clearTimeout(timer)
  toast.hidden=false
  toast.textContent=message
  timer=setTimeout(()=>toast.hidden=true,4500)
}
function fail(error){
  if(error.name!=='AbortError') notify(error.message||String(error))
}
function invoke(fn){
  if(busy) return
  busy=true
  Promise.resolve().then(fn).catch(fail).finally(()=>{busy=false})
}
function show(html){
  ticket++
  modal.innerHTML=html
  decorate(modal)
  if(!modal.open)modal.showModal()
  modal.scrollTop=0
  modal.querySelector('input:not([type=hidden]),textarea,select')?.focus()
}
function dialog(title,content){
  show(`<div class="popup"><div class="row"><h2>${esc(title)}</h2>${button('close','Close','x')}</div>${content}</div>`)
}
function close(){
  ticket++
  if(modal.open)modal.close()
  modal.replaceChildren()
}
modal.addEventListener('cancel',()=>{ticket++;progress?.abort()})
function step(action,project=p(),state=view){
  const result=run({project,action,view:state})
  if(result.error)throw Error(result.error)
  return result
}
function asset(key){
  if(!cache.has(key)){
    if(cache.size>5)cache.delete(cache.keys().next().value)
    cache.set(key,db.asset(record.id,key))
  }
  return cache.get(key)
}
function paint(){
  controller?.abort()
  candidates=[]
  controller=new AbortController()
  canvas=undefined
  if(!page())view.sheet=p().sheets[0]?.id||0
  if(!mark())view.selected=0
  if(!p().conditions.some(c=>c.id===view.condition))view.condition=p().conditions[0]?.id||0
  const scroll=$('.conditions')?.scrollTop||0
  const sheetScroll=$('.sheets')?.scrollTop||0
  const collapsed=new Set([...root.querySelectorAll('.layer:not([open])')].map(el=>el.dataset.layer))
  output=step({op:'read'})
  root.innerHTML=output.body
  if(!guide)root.querySelector('[data-action="review-scope"]')?.remove()
  root.removeAttribute('aria-busy')
  decorate(root)
  document.title=`${p().name} · Plumb`
  for(const el of root.querySelectorAll('.layer'))if(collapsed.has(el.dataset.layer))el.open=false
  if($('.conditions'))$('.conditions').scrollTop=scroll
  if($('.sheets'))$('.sheets').scrollTop=sheetScroll
  if($('#paper'))$('#paper').style.setProperty('--ratio',page().width/page().height)
  for(const [key,stack] of [['undo',undo],['redo',redo]]){
    const el=$(`[data-action="${key}"]`)
    if(el)el.disabled=!stack.length
  }
  if($('#stage')){
    if(!cameras.has(view.sheet))cameras.set(view.sheet,{})
    canvas=bindCanvas({page:page(),project:p(),view:{...view},camera:cameras.get(view.sheet),asset,signal:controller.signal,send:event=>invoke(()=>pointer(event))})
  }
}
function openRecord(next){
  close()
  cache.clear();cameras.clear();undo=[];redo=[];assembly=[];search=[]
  record=next
  view={sheet:p().sheets[0]?.id||0,condition:p().conditions[0]?.id||0,selected:0,tool:'select',tab:'takeoff',bid:0,area:'',group:'condition',legend:false}
  localStorage.setItem('last',record.id)
  paint()
}
async function save(project,assets={}){
  const before=p()
  const next=await db.save(record.id,record.rev,project,assets)
  undo.push(before);if(undo.length>75)undo.shift()
  redo=[];record=next
}
async function change(action,after=()=>{}){
  const result=step(action)
  await save(result.project)
  close()
  after()
  paint()
}
async function travel(from,to){
  if(!from.length)return
  const before=p()
  const next=await db.save(record.id,record.rev,from.at(-1),{})
  from.pop();to.push(before);record=next
  view.bid=0;view.selected=0;view.area=''
  close();paint()
}
function form(panel,id){
  const state={...view,panel}
  if(id&&panel==='condition-edit')state.condition=id
  if(id&&panel==='sheet-edit')state.sheet=id
  if(id&&panel==='bid-edit')state.bid=id
  show(step({op:'form'},p(),state).body)
  if(panel==='condition-new'&&!guide)modal.querySelector('.fm-suggest-row')?.remove()
  if(panel==='condition-edit'){
    const c=p().conditions.find(c=>c.id===state.condition)
    const title=modal.querySelector('form')
    title.insertAdjacentHTML('beforeend',button('freeze',c.locked?'Unlock condition':'Lock condition','',c.id)+button('copy-condition','Duplicate condition','',c.id))
  }
}
function chooseSheet(id,selected=0){
  if(!p().sheets.some(s=>s.id===id))return
  close()
  Object.assign(view,{sheet:id,selected,tab:'takeoff',tool:'select',area:''})
  paint()
  $('.sheet.active')?.scrollIntoView({block:'nearest'})
}
function chooseTool(kind){
  close()
  if(shapes.includes(kind)){
    const c=p().conditions.find(c=>c.id===view.condition&&c.kind===kind&&!c.hidden&&!c.locked)||
      p().conditions.find(c=>c.kind===kind&&!c.hidden&&!c.locked)
    if(!c){show(step({op:'form'},p(),{...view,panel:'condition-new',tool:kind}).body);if(!guide)modal.querySelector('.fm-suggest-row')?.remove();return}
    view.condition=c.id
  }
  view.tool=kind
  if(!['backout','split','attachment'].includes(kind))view.selected=0
  paint()
}
async function pointer(event){
  if(event.op==='error')return notify(event.text)
  if(event.op==='select'){view.selected=event.id;paint();return}
  if(event.op!=='complete')return change(event)
  points=event.points
  const kind=view.tool
  if(kind==='arc'||kind==='circle')return change({op:kind,condition:view.condition,sheet:view.sheet,bid:view.bid,points})
  if(kind==='symbols'){
    const matches=scanSheet(run,$('#base'),page(),points)
    if(!matches.length)throw Error('No clear matches. Zoom in and select a small, distinctive symbol.')
    const condition=p().conditions.find(c=>c.id===view.condition)
    view.tool='review-symbols'
    paint()
    candidates=reviewSymbols(matches,page(),condition,p(),view.bid)
    return
  }
  if(kind==='group'){
    const [a,b]=points
    const inside=({x,y})=>x>=Math.min(a.x,b.x)&&x<=Math.max(a.x,b.x)&&y>=Math.min(a.y,b.y)&&y<=Math.max(a.y,b.y)
    const visible=new Set(p().conditions.filter(c=>!c.hidden&&!c.locked).map(c=>c.id))
    assembly=p().marks.filter(m=>m.sheet===view.sheet&&m.bid===view.bid&&!m.parent&&visible.has(m.condition)&&m.points.every(inside)).map(m=>m.id)
    if(!assembly.length||assembly.length>100)throw Error('Enclose 1–100 complete, unlocked measurements.')
    return dialog('Repeat a group',`<p>${assembly.length} measurements plus their openings. Pick a destination, then click where the top left of the group should go. Real dimensions are preserved.</p>${list(p().sheets.filter(s=>s.scale>0).map(s=>['place',s.name,'copy',s.id]))}`)
  }
  if(kind==='place-assembly')return change({op:kind,ids:assembly,sheet:view.sheet,points})
  if(kind==='scale')return form('scale')
  if(kind==='split'||kind==='backout')return change({op:kind,id:view.selected,points},()=>view.tool='select')
  if(['note','callout','link','zone'].includes(kind)){
    const link=kind==='link'?`<label>Jump to<select name="target">${p().sheets.map(x=>`<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select></label>`:''
    return dialog('Add '+kind,`<form class="list" data-op="annotation"><label>Label<input required name="text" maxlength="300"></label>${link}<button class="primary">Add to sheet</button></form>`)
  }
  if(kind==='attachment'&&!['area','line'].includes(mark()?.kind))throw Error('Select a wall or area before placing an opening.')
  await draw(kind,{})
}
async function draw(kind,fields){
  if(view.bid===999999999)throw Error('Select a single bid before drawing.')
  const condition=shapes.includes(kind)?view.condition:0
  await change({op:'draw',sheet:view.sheet,condition,bid:view.bid,parent:kind==='attachment'?view.selected:0,points,fields:{kind,...fields}})
}
function download(name,data,type){
  const url=URL.createObjectURL(new Blob([data],{type}))
  const a=document.createElement('a')
  a.href=url;a.download=name;a.click()
  setTimeout(()=>URL.revokeObjectURL(url),30000)
}
async function pack(){
  const assets={}
  for(const sheet of p().sheets)assets[sheet.asset]=await asset(sheet.asset)
  return {format:'plumb/1',project:p(),assets}
}
async function unpack(bundle,copy=false){
  if(bundle.format!=='plumb/1')throw Error('Not a Plumb document.')
  const project=step({op:'validate'},bundle.project).project
  const assets={}, keys=new Map()
  for(const s of project.sheets){
    if(!Object.hasOwn(bundle.assets,s.asset)||!bundle.assets[s.asset])throw Error('Missing sheet image.')
    if(!keys.has(s.asset))keys.set(s.asset,crypto.randomUUID())
    const key=keys.get(s.asset)
    assets[key]=bundle.assets[s.asset];s.asset=key
  }
  if(copy)project.name+=' · Copy'
  openRecord(await db.create(project,assets))
}
async function importFiles(files){
  if(!files.length)return
  progress=new AbortController()
  dialog('Importing plans',`<p id="work">Reading sheets…</p>${button('cancel-import','Cancel import')}`)
  const signal=progress.signal
  try{
    const pages=await decodePlans(files,{signal,onProgress:text=>{if($('#work'))$('#work').textContent=text}})
    let project=p()
    const first=project.next,assets={}
    for(const {name,src,width,height,ppi,text,words} of pages){
      const key=crypto.randomUUID()
      assets[key]={src,text,words}
      project=step({op:'add-sheet',fields:{asset:key,name,width:String(width),height:String(height),ppi:String(ppi)}},project).project
    }
    signal.throwIfAborted()
    await save(project,assets)
    chooseSheet(first)
    notify(`Imported ${pages.length} sheet(s). Set scale before measuring.`)
  }finally{progress=null;if($('#work'))close()}
}
async function projects(){
  const entries=await db.list()
  const rows=entries.map(x=>`<div class="row">${button('open',x.name,'file',x.id)}<small>r${x.rev}</small>${button('archive',x.archived?'Restore':'Archive',x.archived?'archive-restore':'archive',x.id)}</div>`)
  dialog('Projects',`<div class="row">${button('new','New project','plus')}${button('unpack','Open package','folder-open')}</div>
    ${p().conditions.length?button('new-rates','New project with current conditions and rates','copy'):''}
    <div class="list">${rows.join('')}</div>${button('sample','Open a new sample','drafting-compass')}`)
}
async function history(){
  const logs=await db.history(record.id)
  const rows=logs.map(x=>`<div class="row"><span>r${x.rev} · ${new Date(x.updated).toLocaleString()}<br><small>${x.actor.startsWith('agent:')?'Agent':'Desktop'} · ${esc(x.name)}</small></span>${x.rev!==record.rev?button('diff','Review','diff',x.rev):'<small>Current</small>'}</div>`)
  dialog('Revision history',`<div class="list">${rows.join('')}</div>`)
}
async function differences(rev){
  const old=(await db.revision(record.id,rev)).project
  const options={...view,area:'',tab:'estimate',bid:999999999}
  const previous=step({op:'read'},old,options).report
  const now=step({op:'read'},p(),options).report
  const price=v=>(v/100).toLocaleString('en-US',{style:'currency',currency:'USD'})
  const ids=new Set([...old.conditions,...p().conditions].map(c=>c.id))
  const changes=[]
  for(const id of ids){
    const a=previous.lines.find(l=>l.condition===id),b=now.lines.find(l=>l.condition===id)
    if(a?.total===b?.total&&a?.qty===b?.qty)continue
    const title=[...p().conditions,...old.conditions].find(c=>c.id===id).name
    changes.push(`<div class="row"><span>${esc(title)}<br><small>${(a?.qty||0).toFixed(2)} → ${(b?.qty||0).toFixed(2)} ${esc(b?.unit||a?.unit)}</small></span>${price((b?.total||0)-(a?.total||0))}</div>`)
  }
  dialog(`Revision ${rev} → ${record.rev}`,`<p>Base and accepted work · ${price(previous.total)} → ${price(now.total)}</p><div class="list">${changes.join('')||'No quantity or rate changes.'}</div>${button('restore','Restore as new revision','rotate-ccw',rev)}`)
}
async function grants(){
  const rows=await db.grants(record.id)
  const info=await db.info()
  dialog('Agent access',`<p>Issue a scoped MCP grant for this project. Expires after one hour. Keep the token in your client’s secret store.</p><div class="list">${list([['issue-read','Allow reading'],['issue-write','Allow editing']])}${rows.map(g=>`<div class="row"><span>${g.write?'Editor':'Reader'} · ${esc(g.id.slice(0,8))}</span>${button('revoke','Revoke','',g.id)}</div>`).join('')}</div>`)
  modal.querySelector('.popup').insertAdjacentHTML('beforeend',`<label>PLUMB_DB<input readonly value="${esc(info.path)}"></label>`)
  if(p().bids.some(b=>b.accepted)){
    modal.querySelector('[data-action="issue-write"]').disabled=true
    modal.querySelector('.popup p').textContent='An accepted bid makes this project read-only for agents, including existing editing grants.'
  }
}
function reviewSection(index){
  const sections=scopeSections(p())
  if(!sections.length)throw Error('Add project notes or conditions before requesting a review.')
  const row=sections[index]
  dialog('Review scope',`<p>Part ${index+1} of ${sections.length} · Only this section will be sent after confirmation.</p>
    <textarea readonly rows="9" aria-label="Selected scope">${esc(row)}</textarea>
    <div class="row">${index?button('review-part','Previous','chevron-left',index-1):''}${index+1<sections.length?button('review-part','Next','chevron-right',index+1):''}
    ${button('review-send','Review this section','file-check-2',index)}</div>`)
}
async function assist(task,index=0){
  const field=task==='classify'?modal.querySelector('[name=name]'):modal.querySelector('textarea')
  const value=field.value
  if(!guide)throw Error('Configure the optional review adapter first.')
  if(!value.trim())throw Error('Enter a description first.')
  const generation=ticket,rev=record.rev
  const result=await db.assist(task,value)
  if(generation!==ticket||rev!==record.rev||(field&&value!==field.value))return
  if(result.error==='cancelled')return
  if(!result.ok)throw Error('No suggestion available. Continue with manual review.')
  if(task==='classify'){
    if(!shapes.includes(result.kind))throw Error('No clear match. Choose the measurement type.')
    modal.querySelector('[name=kind]').value=result.kind
    notify('Suggested type selected. Check it before saving.')
  }else dialog('Scope review',`<p>${esc(result.review)}</p>${button('review-part','Back to sections','file-text',index)}`)
}
async function find(text){
  search=[]
  if(text.trim())for(const s of p().sheets){
    const data=await asset(s.asset)
    const query=text.toLowerCase()
    const hits=Array.isArray(data.words)?data.words.filter(w=>w&&typeof w.text==='string'&&[w.x,w.y,w.w,w.h].every(Number.isFinite)&&w.text.toLowerCase().includes(query)):[]
    if(hits.length||data.text.toLowerCase().includes(query)||s.name.toLowerCase().includes(query))search.push({s,hits})
  }
  dialog('Find on plans',`<form class="row" data-op="search"><input name="query" aria-label="Search text" placeholder="Sheet name or PDF text" required value="${esc(text)}"><button class="primary">Find</button></form>${list(search.map(({s,hits},i)=>['hit',s.name+(hits.length?' · '+hits.length+' matches':''),'search',i]))}<p>${text&&!search.length?'No results. ':''}Scanned images need a searchable text layer.</p>`)
}
async function readSheet(id){
  const sheet=p().sheets.find(s=>s.id===id)
  const generation=ticket
  const {text}=await asset(sheet.asset)
  if(generation!==ticket)return
  if(!text.trim())throw Error('No searchable text on this sheet. Enter the name and calibrate manually.')
  const {suggestion:s}=step({op:'suggest',sheet:id,fields:{text}})
  const form=modal.querySelector('form')
  const links=p().sheets.filter(page=>page.id!==id&&s.links.some(code=>page.name.toUpperCase().split(/\s+/)[0]===code.toUpperCase()))
  $('#sheet-suggestion').innerHTML=`<p class="fm-hint">Review before saving. A suggested scale always needs verification.</p>
    ${s.name?button('use-title','Use title: '+s.name,'file',s.name):'<p>No clear title found.</p>'}
    ${s.scale>0?button('use-scale','Use scale: '+s.label,'ruler',s.scale):'<p>No unambiguous scale found.</p>'}
    ${links.length?'<p>Go to referenced sheet without saving:</p>'+list(links.map(page=>['sheet',page.name,'link',page.id])):''}`
  decorate(form)
}
async function action(key,raw=0){
  const id=Number(raw)
  const [verb,arg]=key.split(':')
  if(verb==='tab'){
    close()
    view.tab=arg
    if(arg==='takeoff'){view.area='';if(view.bid===999999999)view.bid=0}
    return paint()
  }
  if(verb==='tool')return chooseTool(arg)
  if(verb==='compare-mode'){close();return canvas?.compare(arg)}
  switch(key){
    case 'close':close();break
    case 'projects':return projects()
    case 'open':return openRecord(await db.read(raw))
    case 'new':case 'new-rates':{
      const template=key==='new-rates'?step({op:'rate-template'}).project:{name:'New project'}
      const data=step({op:'form'},template,{panel:'project-edit'})
      show(data.body)
      modal.querySelector('form').dataset.op=key
      if(key==='new-rates')modal.querySelector('select[name=unit]').disabled=true
      modal.querySelector('input[name=name]')?.select()
      break
    }
    case 'sample':return openRecord(await db.create(run({action:{op:'sample'}}).project,{}))
    case 'archive':{
      const item=(await db.list()).find(x=>x.id===raw)
      if(!item.archived&&!confirm('Archive this project? You can restore it from Projects.'))return
      await db.archive(raw,item.rev,!item.archived)
      if(record.id===raw)openRecord(await db.read(raw))
      return projects()
    }
    case 'duplicate-project':return unpack(await pack(),true)
    case 'save-package':{
      const data=new Blob([JSON.stringify(await pack())],{type:'application/json'})
      if(data.size>maxBundleBytes)throw Error('Project exceeds the 225 MB portable package limit. Use a local database backup.')
      download(p().name+'.plumb',data,data.type);close();break
    }
    case 'unpack':$('#bundle').click();break
    case 'import':$('#files').click();break
    case 'sheet':return chooseSheet(id)
    case 'read-sheet':return readSheet(id)
    case 'use-title':modal.querySelector('[name=name]').value=raw;break
    case 'use-scale':{
      const el=modal.querySelector('[name=preset]')
      if(!el)throw Error('This sheet needs manual calibration.')
      el.add(new Option('From PDF · '+id.toPrecision(5)+' '+p().unit+' per pixel','pdf:'+raw,true,true))
      break
    }
    case 'batch':{
      const counts=p().conditions.filter(c=>c.kind==='count'&&!c.hidden&&!c.locked)
      return dialog('Takeoff tools',`<h3>Curved shapes</h3>${list([['curve:arc','Three-point arc','waypoints'],['curve:circle','Circular area','circle']])}
        <h3>Find symbols</h3><p>Choose a count, then box one symbol on the drawing. Review matches before adding them.</p>
        ${list(counts.map(c=>['scan',c.name,'scan',c.id]))}${!counts.length?button('tool:count','Create a count condition','plus'):''}
        <h3>Repeat a group</h3><p>Box several measurements to place copies on a calibrated sheet.</p>${button('tool:group','Select a group','square-dashed')}`)
    }
    case 'curve:arc':case 'curve:circle':{
      const type=arg==='arc'?'line':'area'
      const choices=p().conditions.filter(c=>c.kind===type&&!c.hidden&&!c.locked)
      if(!choices.length)return chooseTool(type)
      return dialog('Choose a condition',list(choices.map(c=>[arg,c.name,'',c.id])))
    }
    case 'arc':case 'circle':view.condition=id;return chooseTool(key)
    case 'toggle-layer':{
      const layer=p().conditions.find(c=>c.id===id).layer
      const hide=p().conditions.some(c=>c.layer===layer&&!c.hidden)
      return change({op:'layer',fields:{layer,hidden:hide?'yes':'no'}},()=>{view.tool='select';view.selected=0})
    }
    case 'scan':view.condition=id;return chooseTool('symbols')
    case 'place':chooseSheet(id);return chooseTool('place-assembly')
    case 'apply-symbols':{
      const selected=candidates.filter(c=>c.selected).map(c=>c.point)
      if(!selected.length)throw Error('Select at least one symbol.')
      return change({op:'counts',sheet:view.sheet,bid:view.bid,condition:view.condition,points:selected},()=>view.tool='select')
    }
    case 'previous':case 'next':{
      const n=p().sheets.length
      if(!n)return
      return chooseSheet(p().sheets[(p().sheets.indexOf(page())+n+(key==='next'?1:-1))%n].id)
    }
    case 'condition':{
      const item=p().conditions.find(c=>c.id===id)
      if(item.hidden||item.locked)return form('condition-edit',id)
      view.condition=id
      return chooseTool(item.kind)
    }
    case 'freeze':case 'visibility':return change({op:key,id},()=>{view.tool='select';view.selected=0})
    case 'copy-condition':{
      const c=p().conditions.find(c=>c.id===id)
      const {name,kind,layer,code,color,basis}=c
      const fields={name:name+' copy',kind,layer,code,color,basis}
      for(const k of ['width','depth','height','slope','waste'])fields[k]=String(c[k])
      for(const k of ['material','labor','sub'])fields[k]=String(c[k]/100)
      return change({op:'condition',fields})
    }
    case 'condition-new':case 'condition-edit':case 'sheet-edit':case 'mark-edit':case 'bid-new':case 'bid-edit':case 'project-edit':case 'alignment':
      return form(key,id)
    case 'clear':view.selected=0;return chooseTool('select')
    case 'duplicate':case 'simplify':case 'delete':
      if(!mark())return
      if(key==='delete'&&p().marks.some(m=>m.parent===mark().id)&&!confirm('Delete this mark and its openings?'))return
      return change({op:key,id:view.selected})
    case 'mark-more':{
      const choices=p().conditions.filter(c=>c.kind===mark().kind&&c.id!==mark().condition).map(c=>['reassign','Move to '+c.name,'replace',c.id])
      dialog('Selected mark',list([['simplify','Simplify vertices','waypoints'],...choices,...p().sheets.filter(s=>s.id!==view.sheet).map(s=>['copy-sheet','Copy to '+s.name,'copy',s.id])]))
      break
    }
    case 'copy-sheet':return change({op:'duplicate',id:view.selected,sheet:id,points:[{x:0,y:0}]},()=>{view.sheet=id;view.selected=0})
    case 'reassign':return change({op:'reassign',id:view.selected,condition:id})
    case 'trace':{
      const m=p().marks.find(x=>x.id===id)
      view.bid=m.bid
      view.condition=m.condition
      const c=p().conditions.find(x=>x.id===m.condition)
      if(c?.hidden){if(!confirm('Show this hidden condition to inspect its marks?'))return;await change({op:'visibility',id:c.id})}
      chooseSheet(m.sheet,id)
      const center=axis=>m.points.reduce((total,pt)=>total+pt[axis],0)/m.points.length
      canvas.focus(center('x'),center('y'))
      break
    }
    case 'fit':return canvas?.fit()
    case 'zoom-in':return canvas?.zoom(1.25)
    case 'zoom-out':return canvas?.zoom(.8)
    case 'undo':return travel(undo,redo)
    case 'redo':return travel(redo,undo)
    case 'lock':case 'unlock':return change({op:key})
    case 'export':return dialog('Export',list([['csv','Quantities and prices · CSV','file-text'],['pdf','Save this view as PDF','file-down'],['print','Print this view','printer'],['save-package','Portable project with plans','file-down']]))
    case 'pdf':{
      close()
      if($('#base'))await $('#base').decode()
      await document.fonts.ready
      const bytes=await db.pdf()
      download(p().name+' - '+(view.tab==='takeoff'?page()?.name||'Drawing':view.tab)+'.pdf',bytes,'application/pdf')
      return
    }
    case 'csv':{
      const result=step({op:'csv'})
      if(output.report.issues.length&&!confirm('There are open review items. Export a working CSV anyway?'))return
      download(p().name+'.csv',result.csv,'text/csv;charset=utf-8')
      close();break
    }
    case 'print':close();return window.print()
    case 'history':return history()
    case 'diff':return differences(id)
    case 'restore':{
      const past=await db.revision(record.id,id)
      if(!confirm('Restore this revision? Your current version stays in history.'))return
      await save(past.project)
      return openRecord(record)
    }
    case 'find':return find('')
    case 'hit':{
      const {s,hits}=search[id];chooseSheet(s.id)
      if(hits.length){
        canvas.focus(hits[0].x,hits[0].y)
        for(const w of hits){
          const box=document.createElementNS('http://www.w3.org/2000/svg','rect')
          for(const [k,v] of Object.entries({x:w.x,y:w.y,width:w.w,height:w.h,fill:'#ffdc0077','pointer-events':'none'}))box.setAttribute(k,v)
          $('#drawing').append(box)
        }
      }
      break
    }
    case 'compare':
      if(!page()?.overlay)return form('alignment')
      return dialog('Revision overlay',`<p>Red shows removed work. Blue shows additions.</p>${list([['compare-mode:base','Original'],['compare-mode:both','Both sheets'],['compare-mode:revision','Revision'],['alignment','Align or remove overlay']])}`)
    case 'markup':return dialog('Markup',list([['tool:dimension','Dimension','ruler'],['tool:zone','Phase zone','pentagon'],['tool:note','Text note','type'],['tool:callout','Callout','sticky-note'],['tool:highlight','Highlight','highlighter'],['tool:arrow','Arrow','move-right'],['tool:rectangle','Rectangle','square'],['tool:oval','Oval','circle'],['tool:cloud','Revision cloud','cloud'],['tool:ink','Freehand ink','pencil'],['tool:link','Link to sheet','link'],['legend',view.legend?'Hide legend':'Show legend','clipboard-list']]))
    case 'legend':close();view.legend=!view.legend;return paint()
    case 'more':return dialog('Project menu',list([['projects','Manage projects','folder-open'],['project-edit','Project settings','settings'],['duplicate-project','Duplicate project','copy'],['import','Import plans','file-plus-2'],[p().locked?'unlock':'lock',p().locked?'Unlock project':'Lock project','lock-keyhole'],['grants','Agent access','link'],['theme','Switch appearance','moon'],['reload','Reload saved changes','refresh-cw'],['help','Keyboard shortcuts','keyboard']]))
    case 'reload':return openRecord(await db.read(record.id))
    case 'theme':document.documentElement.classList.toggle('dark');localStorage.setItem('theme',document.documentElement.className);close();break
    case 'help':return dialog('Keyboard shortcuts',`<p>V · Select     H · Pan     S · Set scale\nL · Line     A · Area     C · Count     D · Dimension\nEnter or double-click · Finish a shape\nBackspace · Remove last point\nEscape · Cancel or deselect\nDelete · Remove selection\nShift · Constrain drawing angle\n+ / − · Zoom     0 · Fit page\nPage Up / Down · Change sheets\nCtrl or ⌘ with Z · Undo, Shift Z · Redo\nCtrl or ⌘ with F · Search, P · Print, S · Save package</p><p>Edits save locally. Check scale against a known distance before pricing.</p>`)
    case 'grants':return grants()
    case 'issue-read':case 'issue-write':{
      const grant=await db.issue(record.id,key==='issue-write',60)
      dialog('Copy your token',`<p>It will only be shown once. Store it privately as PLUMB_TOKEN.</p><textarea readonly>${esc(grant.token)}</textarea>${button('grants','Done')}`)
      break
    }
    case 'revoke':await db.revoke(record.id,raw);return grants()
    case 'review-scope':return reviewSection(0)
    case 'review-part':return reviewSection(id)
    case 'review-send':return assist('review',id)
    case 'suggest-kind':return assist('classify')
    default:throw Error('Unavailable command.')
  }
}
document.addEventListener('click',event=>{
  const el=event.target.closest('[data-action]')
  if(!el)return
  event.preventDefault()
  if(el.dataset.action==='cancel-import'||(progress&&el.dataset.action==='close')){progress?.abort();return}
  invoke(()=>action(el.dataset.action,el.dataset.id))
})
document.addEventListener('submit',event=>{
  event.preventDefault()
  const f=event.target
  const {op,id,sheet}=f.dataset,fields=Object.fromEntries(new FormData(f))
  invoke(async()=>{
    if(op==='new'||op==='new-rates'){
      const result=step({op:'project',fields},op==='new-rates'?step({op:'rate-template'}).project:{})
      return openRecord(await db.create(result.project,{}))
    }
    if(op==='search')return find(fields.query)
    if(op==='annotation')return draw(view.tool,fields)
    const cmd={op,id:Number(id||0),sheet:Number(sheet||0),fields}
    if(op==='sheet'&&fields.preset){
      if(p().marks.some(m=>m.sheet===cmd.sheet)&&!confirm('Recalculate all measurements and clear scale verification on this sheet?'))return
      const settings=fields.preset.startsWith('pdf:')?{scale:fields.preset.slice(4)}:{preset:fields.preset}
      const draft=step(cmd).project
      await save(step({op:'scale',sheet:cmd.sheet,fields:settings},draft).project)
      cameras.delete(cmd.sheet)
      close();paint();return
    }
    if(op==='scale'){
      cmd.points=points
      if(p().marks.some(m=>m.sheet===cmd.sheet)&&!confirm('Recalculate all measurements on this sheet using the new scale?'))return
    }
    await change(cmd,()=>{
      if(op==='condition'&&!cmd.id){view.condition=p().next-1;view.tool=fields.kind}
      if(op==='bid'&&!cmd.id)view.bid=p().next-1
      if(op==='scale')view.tool='select'
      if(op==='sheet')cameras.delete(cmd.sheet)
    })
  })
})
document.addEventListener('change',event=>{
  const el=event.target
  if(el.dataset.view){
    view[el.dataset.view]=el.dataset.view==='bid'?Number(el.value):el.value
    view.selected=0
    return invoke(paint)
  }
  if(!el.files?.length)return
  const files=Array.from(el.files)
  el.value=''
  invoke(async()=>{
    if(el.id==='bundle'){
      if(files[0].size>maxBundleBytes)throw Error('Package exceeds 225 MB.')
      return unpack(JSON.parse(await files[0].text()))
    }
    await importFiles(files)
  })
})
document.addEventListener('keydown',e=>{
  if(modal.open||busy||e.target.matches('input,select,textarea,[contenteditable]'))return
  if(e.key==='Enter'&&!e.target.closest('button'))return canvas?.finish()
  if(e.key==='Backspace'&&canvas?.back())return
  if(e.key==='Escape'&&canvas?.cancel())return
  const cmd=e.metaKey||e.ctrlKey
  const map=cmd?{z:e.shiftKey?'redo':'undo',y:'redo',d:'duplicate',f:'find',p:'print',s:'save-package',o:'projects'}:
    {v:'tool:select',h:'tool:pan',s:'tool:scale',a:'tool:area',l:'tool:line',c:'tool:count',d:'tool:dimension',escape:'clear',delete:'delete',pageup:'previous',pagedown:'next','+':'zoom-in','=':'zoom-in','-':'zoom-out','0':'fit','?':'help'}
  const key=map[e.key.toLowerCase()]
  if(key){e.preventDefault();invoke(()=>action(key))}
})
async function start(){
  document.documentElement.className=localStorage.getItem('theme')==='dark'?'dark':''
  run=engine(await (await fetch('./plumb.wasm')).arrayBuffer())
  guide=(await db.info()).guide
  const projects=await db.list()
  const current=projects.find(x=>!x.archived&&x.id===localStorage.getItem('last'))||projects.find(x=>!x.archived)
  openRecord(current?await db.read(current.id):await db.create(run({action:{op:'sample'}}).project,{}))
}
start().catch(error=>{root.textContent='Unable to open Plumb: '+error.message;console.error(error)})
