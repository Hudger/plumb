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
let clipboard, replacing, returnSheets=[], searchText='', stagedPages
const maxBundleBytes=225*1024*1024
const cameras = new Map(), cache = new Map()
const esc = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;')
const button = (action,label,icon='',id=0) => `<button type="button" data-action="${action}" data-id="${esc(id)}"><i class="glyph" data-icon="${icon}"></i>${esc(label)}</button>`
const list = rows => `<div class="list">${rows.map(row=>button(...row)).join('')}</div>`
const p = () => record.project
const mark = () => p().marks.find(m=>m.id===view.selected)
const selected = () => view.selection.length?view.selection:mark()?[view.selected]:[]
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
  stagedPages=null
  if(modal.open)modal.close()
  modal.replaceChildren()
}
modal.addEventListener('cancel',()=>{ticket++;progress?.abort();stagedPages=null})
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
  if(view.tab!=='takeoff'||view.tool!=='select')view.selection=[]
  if(view.selection.length){
    const visible=new Set(p().conditions.filter(c=>!c.hidden).map(c=>c.id))
    const valid=p().marks.filter(m=>m.sheet===view.sheet&&m.bid===view.bid&&(!m.condition||visible.has(m.condition)))
    setSelection(view.selection.filter(id=>valid.some(m=>m.id===id)))
  }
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
    for(const id of view.selection)$('[data-mark="'+id+'"]')?.classList.add('picked')
    if(!cameras.has(view.sheet))cameras.set(view.sheet,{})
    canvas=bindCanvas({page:page(),project:p(),view:{...view},camera:cameras.get(view.sheet),asset,signal:controller.signal,send:event=>invoke(()=>pointer(event))})
  }
}
function openRecord(next){
  close()
  cache.clear();cameras.clear();undo=[];redo=[];assembly=[];search=[]
  record=next
  clipboard=null;replacing=null;returnSheets=[];searchText=''
  view={sheet:p().sheets[0]?.id||0,condition:p().conditions[0]?.id||0,selected:0,selection:[],tool:'select',tab:'takeoff',bid:0,area:'',group:'condition',legend:false}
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
  view.bid=0;view.selected=0;view.selection=[];view.area=''
  close();paint()
}
function form(panel,id){
  const state={...view,panel}
  if(id&&panel==='condition-edit')state.condition=id
  if(id&&panel==='sheet-edit')state.sheet=id
  if(id&&panel==='image')state.sheet=id
  if(id&&panel==='bid-edit')state.bid=id
  show(step({op:'form'},p(),state).body)
  if(panel==='condition-new'&&!guide)modal.querySelector('.fm-suggest-row')?.remove()
  if(panel==='condition-edit'){
    const c=p().conditions.find(c=>c.id===state.condition)
    const title=modal.querySelector('form')
    title.insertAdjacentHTML('beforeend',button('freeze',c.locked?'Unlock condition':'Lock condition','',c.id)+button('copy-condition','Duplicate condition','',c.id))
  }
}
function setSelection(ids){
  const unique=[...new Set(ids)]
  if(unique.length>100)throw Error('Select up to 100 marks at a time.')
  view.selected=unique.length===1?unique[0]:0
  view.selection=unique.length>1?unique:[]
}
function chooseSheet(id,selected=0,remember=true){
  if(!p().sheets.some(s=>s.id===id))return
  if(remember&&view.sheet&&view.sheet!==id){
    returnSheets.push(view.sheet)
    if(returnSheets.length>100)returnSheets.shift()
  }
  close()
  Object.assign(view,{sheet:id,selected,selection:[],tab:'takeoff',tool:'select',area:''})
  paint()
  $('.sheet.active')?.scrollIntoView({block:'nearest'})
}
function chooseTool(kind){
  close()
  if(clipboard&&kind!=='place-assembly')clipboard.placing=false
  view.selection=[]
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
  if(event.op==='select'){setSelection(event.id?[event.id]:[]);paint();return}
  if(event.op==='toggle'){
    const ids=selected()
    setSelection(ids.includes(event.id)?ids.filter(x=>x!==event.id):[...ids,event.id])
    return paint()
  }
  if(event.op==='move'&&view.selection.includes(event.id)){
    try{return await change({...event,ids:view.selection})}catch(e){paint();throw e}
  }
  if(event.op!=='complete')return change(event)
  points=event.points
  const kind=view.tool
  if(kind==='zoom-region'){canvas.frame(...points);return chooseTool('select')}
  if(kind==='deskew'){
    const [a,b]=points
    const angle=Math.atan2(b.y-a.y,b.x-a.x)*180/Math.PI
    const nearest=angle-90*Math.round(angle/90)
    const deskew=(page().mirrorX!==page().mirrorY?1:-1)*nearest
    return change({op:'sheet',sheet:view.sheet,fields:{deskew:String(deskew)}},()=>{view.tool='select';cameras.delete(view.sheet)})
  }
  if(kind==='marquee'){
    const [a,b]=points
    const visible=new Set([...document.querySelectorAll('[data-mark]')].map(el=>Number(el.dataset.mark)))
    const within=({x,y})=>x>=Math.min(a.x,b.x)&&x<=Math.max(a.x,b.x)&&y>=Math.min(a.y,b.y)&&y<=Math.max(a.y,b.y)
    const ids=p().marks.filter(m=>visible.has(m.id)&&m.points.every(within)).map(m=>m.id)
    setSelection(ids)
    view.tool='select';paint()
    if(!ids.length)notify('No complete marks inside the selection.')
    return
  }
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
  if(kind==='place-assembly'){
    if(clipboard?.placing){
      if(clipboard.rev!==record.rev)throw Error('The source changed. Select and copy the marks again.')
      const first=p().next
      let draft=step({op:kind,ids:clipboard.ids,sheet:view.sheet,points}).project
      if(clipboard.cut)draft=step({op:'delete',ids:clipboard.ids},draft).project
      await save(draft)
      if(clipboard.cut)clipboard=null
      else clipboard={...clipboard,placing:false,rev:record.rev}
      view.tool='select'
      setSelection(p().marks.filter(m=>m.id>=first&&!m.parent).map(m=>m.id))
      return paint()
    }
    return change({op:kind,ids:assembly,sheet:view.sheet,points})
  }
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
async function pack(project=p()){
  const assets={}
  for(const sheet of project.sheets)assets[sheet.asset]=await asset(sheet.asset)
  return {format:'plumb/1',project,assets}
}
async function downloadProject(project){
  const data=new Blob([JSON.stringify(await pack(project))],{type:'application/json'})
  if(data.size>maxBundleBytes)throw Error('Project exceeds the 225 MB portable package limit. Export fewer sheets.')
  download(project.name+'.plumb',data,data.type);close()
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
async function importFiles(files,replace=0,pick=false){
  if(!files.length)return
  progress=new AbortController()
  dialog('Importing plans',`<p id="work">Reading sheets…</p>${button('cancel-import','Cancel import')}`)
  const signal=progress.signal
  try{
    const pages=await decodePlans(files,{signal,onProgress:text=>{if($('#work'))$('#work').textContent=text}})
    if(replace&&pages.length!==1)throw Error('Choose a file containing exactly one replacement page.')
    signal.throwIfAborted()
    if(pick){
      stagedPages=pages
      return sheetPicker('import-pages',pages.map(({name},id)=>({name,id})))
    }
    if(replace&&!confirm('Replace this plan and clear its scale verification and revision alignments? The original stays in history.'))return
    await addPages(pages,replace)
  }catch(e){close();throw e}finally{progress=null;if($('#work'))close()}
}
async function addPages(pages,replace=0){
  let project=p()
  const first=project.next,assets={}
  for(const {name,src,width,height,ppi,text,words} of pages){
    const key=crypto.randomUUID()
    assets[key]={src,text,words}
    project=step({op:replace?'replace-sheet':'add-sheet',sheet:replace,fields:{asset:key,name,width:String(width),height:String(height),ppi:String(ppi)}},project).project
  }
  await save(project,assets)
  if(replace){cameras.clear();chooseSheet(replace);notify('Sheet replaced. Check the alignment and verify its scale.');return}
  chooseSheet(first)
  notify(`Added ${pages.length} sheet(s). Set scale before measuring.`)
}
function sheetPicker(op,sheets,source=0){
  const [title,hint,submit]={
    'share-scale':['Apply drawing scale','Measurements will be recalculated for the selected sheets. Verify each scale before pricing.','Apply scale'],
    'import-pages':['Choose pages','Select pages from your files in reading order.','Import selected'],
    exchange:['Package selected sheets','Includes project details, notes, bids, conditions and rates. Only selected plans and their marks are included.','Save package']
  }[op]
  if(!sheets.length)throw Error('No eligible sheets. Check the plan density and the number of sheets.')
  const rows=sheets.map(({name,id})=>`<label class="row"><input type="checkbox" name="page" value="${id}">${esc(name)}</label>`)
  dialog(title,`<p>${hint}</p><form data-op="${op}" data-sheet="${source}" class="list page-picker"><label class="row"><input type="checkbox" id="all-pages">Select all</label>${rows.join('')}<button class="primary">${submit}</button></form>`)
}
async function gallery(start){
  const group=p().sheets.slice(start,start+9)
  const row=(id,name)=>`<button data-action="sheet" data-id="${id}"><img id="preview-${id}" alt="">${esc(name)}</button>`
  dialog('Sheet gallery',`<div class="gallery">${group.map(s=>row(s.id,s.name)).join('')}</div><div class="row">${start?button('gallery','Previous','chevron-left',start-9):''}<small>${start+1}–${start+group.length} of ${p().sheets.length}</small>${start+group.length<p().sheets.length?button('gallery','Next','chevron-right',start+9):''}</div>`)
  const generation=ticket
  for(const s of group){
    const data=await asset(s.asset)
    if(generation!==ticket)return
    $('#preview-'+s.id).src=data.src
  }
}
async function sharing(op){
  const generation=ticket
  const result=await db.sharing(op,record.id,record.rev)
  if(op==='info'){
    if(generation!==ticket)return
    const local=result?`<p>${esc(result.directory)}<br>Shared revision ${result.rev} · ${record.rev===result.localRev?'No local edits since sync':'Local edits pending'}</p>${button('sync','Sync now','refresh-cw')}`:button('publish','Share this project in an empty folder','upload')
    return dialog('Shared projects',`<h3>${esc(p().name)}</h3>${local}<p>Work offline on your own copy, then sync to a trusted shared drive. Use a folder with immediate updates and hard links, not a cloud mirror. Anyone with folder access can read the full project.</p>${button('join','Open a shared folder','folder-open')}`)
  }
  if(!result)return
  if(op==='join'||op==='fork')return openRecord(result)
  if(op==='publish'){close();notify('Shared project created. Use Sync now after making changes.');return}
  if(result.status==='conflict')return dialog('Both copies changed',`<p>Your work and the shared version are intact. Open the shared version as a separate local project to compare them.</p>${button('fork','Open separate copy','copy')}`)
  if(result.status==='pull')openRecord(result.record)
  else close()
  notify({push:'Changes published.',pull:'Updated from the shared folder.',current:'Already up to date.'}[result.status])
}
async function projects(){
  const entries=await db.list()
  const rows=entries.map(x=>`<div class="row">${button('open',x.name,'file',x.id)}<small>r${x.rev}</small>${button('archive',x.archived?'Restore':'Archive',x.archived?'archive-restore':'archive',x.id)}</div>`)
  dialog('Projects',`<div class="row">${button('new','New project','plus')}${button('unpack','Open package','folder-open')}</div>
    ${button('sharing','Shared projects','refresh-cw')}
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
  const generation=ticket
  searchText=text.trim()
  search=[]
  let scans=0
  if(searchText)for(const s of p().sheets){
    const data=await asset(s.asset)
    if(ticket!==generation)return
    const words=(Array.isArray(data.words)?data.words:[]).filter(w=>w&&typeof w.text==='string'&&[w.x,w.y,w.w,w.h].every(Number.isFinite))
    const matches=rows=>run({action:{op:'search',fields:{query:searchText}},rows}).hits
    if(!words.length&&!data.text?.trim())scans++
    const found=words.length?matches(words.map(w=>w.text)):[]
    for(const {first,last} of found)search.push({s,hits:words.slice(first,last+1)})
    if(!found.length&&(matches([s.name]).length||matches([data.text||'']).length))search.push({s,hits:[]})
    if(search.length>=500){search.length=500;break}
  }
  dialog('Find on plans',`<form class="row" data-op="search"><input name="query" aria-label="Search text" placeholder="Sheet name or PDF text" required maxlength="512" value="${esc(text)}"><button class="primary">Find</button></form><p>${searchText?`${search.length===500?'First ':''}${search.length} results. `:''}${scans?`${scans} sheets without searchable text. `:''}Scanned images need a text layer.</p>${list(search.map(({s,hits},i)=>['hit',s.name+(hits.length?' · '+hits.map(w=>w.text).join(' ').slice(0,65):''),'search',i]))}`)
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
    case 'sharing':return sharing('info')
    case 'join':case 'sync':case 'fork':case 'publish':return sharing(key)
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
    case 'save-package':return downloadProject(p())
    case 'exchange':return sheetPicker(key,p().sheets)
    case 'share-scale':return sheetPicker(key,p().sheets.filter(s=>s.id!==id&&s.ppi>0),id)
    case 'unpack':$('#bundle').click();break
    case 'import':$('#files').click();break
    case 'import-range':$('#rangefiles').click();break
    case 'blank-sheet':return dialog('Blank sheet',`<form class="list" data-op="blank"><label>Sheet name<input name="name" required value="Sketch"></label><label>Paper size<select name="size"><option value="17">11 × 17 in</option><option value="36">24 × 36 in</option><option value="a3">A3</option></select></label><button class="primary">Add sheet</button></form>`)
    case 'replace-sheet':replacing=id;$('#replacement').click();break
    case 'gallery':return gallery(id||0)
    case 'sheet':return chooseSheet(id)
    case 'back-sheet':{
      const prior=returnSheets.pop()
      if(prior)return chooseSheet(prior,0,false)
      break
    }
    case 'image':return form('image',id||view.sheet)
    case 'level':chooseSheet(id);return chooseTool('deskew')
    case 'reset-image':return change({op:'sheet',sheet:id,fields:{deskew:'0',mirrorX:'no',mirrorY:'no',invert:'no',bitonal:'no',brightness:'100',contrast:'100'}},()=>cameras.delete(id))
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
    case 'place':if(clipboard)clipboard.placing=false;chooseSheet(id);return chooseTool('place-assembly')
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
    case 'select-all':
      if(!canvas)return
      setSelection([...root.querySelectorAll('[data-mark]')].map(el=>Number(el.dataset.mark)))
      view.tool='select';return paint()
    case 'copy':case 'cut':{
      const ids=selected()
      if(!ids.length)return
      const marks=p().marks.filter(m=>ids.includes(m.id))
      if(marks.some(m=>!shapes.includes(m.kind)||(m.parent&&!ids.includes(m.parent))))throw Error('Select measurements and include the hosts of any openings.')
      clipboard={ids,rev:record.rev,bid:view.bid,cut:key==='cut',placing:false}
      close()
      notify(`${ids.length} selected. Paste on a calibrated sheet in this bid${clipboard.cut?' to complete the move':''}.`)
      break
    }
    case 'paste':
      if(!clipboard||!canvas)return
      if(clipboard.rev!==record.rev||clipboard.bid!==view.bid)throw Error('Copy the marks again in the current bid.')
      if(!page().scale)throw Error('Calibrate the destination sheet first.')
      clipboard.placing=true
      return chooseTool('place-assembly')
    case 'transform':return dialog('Transform selection',`<form data-op="transform" class="list">
      <label>Rotation in degrees<input name="angle" type="number" step="any" value="0" required></label>
      <label>Size multiplier<input name="scale" type="number" step="any" min="0.000001" value="1" required></label>
      <label>Mirror<select name="flip"><option value="">None</option><option value="horizontal">Left to right</option><option value="vertical">Top to bottom</option></select></label>
      <p>Changes measured quantities when resized. Attached openings follow the selection.</p><button class="primary">Apply transform</button></form>`)
    case 'assign-selection':return dialog('Assign location',`<form data-op="location" class="list"><label>Building / floor / room<input name="area" list="locations" placeholder="East wing / Level 1 / Lobby" maxlength="150"></label><datalist id="locations">${[...new Set(p().marks.map(m=>m.area).filter(Boolean))].map(name=>`<option value="${esc(name)}"></option>`).join('')}</datalist><button class="primary">Assign to ${selected().length} marks</button></form>`)
    case 'tiles':{
      const length=p().unit==='m'?'0.3':'1'
      const num=(key,name,value)=>`<label>${name} (${p().unit})<input type="number" step="any" required name="${key}" value="${value}"></label>`
      return dialog('Tile layout',`<form class="list" data-op="tiles"><div class="row">${num('width','Width',length)}${num('height','Length',length)}</div><div class="row">${num('offsetX','Horizontal shift',0)}${num('offsetY','Vertical shift',0)}</div><p>One flat area, excluding holes. Cuts count as individual pieces before reuse, waste or repeats.</p><button class="primary">Preview layout</button></form>`)
    }
    case 'duplicate':case 'simplify':case 'delete':case 'join-paths':{
      const ids=selected()
      if(!ids.length)return
      if(key==='delete'&&(ids.length>1||p().marks.some(m=>ids.includes(m.parent)))&&!confirm('Delete the selection and all attached openings?'))return
      return change({op:key,ids},()=>{if(key==='delete'||key==='join-paths')setSelection([])})
    }
    case 'mark-more':{
      const ids=selected(),marks=p().marks.filter(m=>ids.includes(m.id))
      const choices=p().conditions.filter(c=>marks.every(m=>c.kind===m.kind)&&marks.some(m=>m.condition!==c.id)&&!c.hidden&&!c.locked).map(c=>['reassign','Move to '+c.name,'replace',c.id])
      if(mark()?.kind==='area')choices.unshift(['tiles','Tile layout','square-dashed'])
      if(marks.length===2&&marks.every(m=>m.kind==='line'))choices.unshift(['join-paths','Join connected lines','waypoints'])
      dialog('Selection',list([...choices,['transform','Transform','rotate-cw'],['copy','Copy measurements','copy'],['cut','Cut measurements','scissors'],['simplify','Simplify vertices','waypoints'],...p().sheets.filter(s=>s.id!==view.sheet).map(s=>['copy-sheet','Copy to '+s.name,'copy',s.id])]))
      break
    }
    case 'copy-sheet':return change({op:'duplicate',ids:selected(),sheet:id,points:[{x:0,y:0}]},()=>{view.sheet=id;setSelection([])})
    case 'reassign':return change({op:'reassign',ids:selected(),condition:id})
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
    case 'zoom-menu':return dialog('View sheet',`<form class="row" data-op="zoom"><label>Zoom (%)<input type="number" name="zoom" required min="1" max="3200" value="${Math.round(cameras.get(view.sheet).k*100)}"></label><button class="primary">Set zoom</button></form>${list([['fit','Fit drawing','scan'],['tool:zoom-region','Zoom to rectangle','zoom-in'],['gallery','Sheet gallery','layers'],...(returnSheets.length?[['back-sheet','Back to previous sheet','chevron-left']]:[])])}`)
    case 'fit':close();return canvas?.fit()
    case 'zoom-in':return canvas?.zoom(1.25)
    case 'zoom-out':return canvas?.zoom(.8)
    case 'undo':return travel(undo,redo)
    case 'redo':return travel(redo,undo)
    case 'lock':case 'unlock':return change({op:key})
    case 'export':return dialog('Export',list([['csv','Quantities and prices · CSV','file-text'],['pdf','Save this view as PDF','file-down'],['print','Print this view','printer'],['save-package','Portable project with plans','file-down'],['exchange','Package selected sheets','layers']]))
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
    case 'find':return find(searchText)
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
      $('#stage').insertAdjacentHTML('beforeend',`<div class="inspect"><strong>${esc(searchText)}</strong><span>${id+1} of ${search.length}</span>${button('hit','Previous','chevron-left',(id+search.length-1)%search.length)}${button('hit','Next','chevron-right',(id+1)%search.length)}${button('clear','Close','x')}</div>`)
      decorate($('#stage .inspect'))
      break
    }
    case 'compare':
      if(!page()?.overlay)return form('alignment')
      return dialog('Revision overlay',`<p>Red shows removed work. Blue shows additions.</p>${list([['compare-mode:base','Original'],['compare-mode:both','Both sheets'],['compare-mode:revision','Revision'],['alignment','Align or remove overlay']])}`)
    case 'markup':return dialog('Markup',list([['tool:dimension','Dimension','ruler'],['tool:zone','Phase zone','pentagon'],['tool:note','Text note','type'],['tool:callout','Callout','sticky-note'],['tool:highlight','Highlight','highlighter'],['tool:arrow','Arrow','move-right'],['tool:rectangle','Rectangle','square'],['tool:oval','Oval','circle'],['tool:cloud','Revision cloud','cloud'],['tool:ink','Freehand ink','pencil'],['tool:link','Link to sheet','link'],['legend',view.legend?'Hide legend':'Show legend','clipboard-list']]))
    case 'legend':close();view.legend=!view.legend;return paint()
    case 'more':return dialog('Project menu',list([['projects','Manage projects','folder-open'],['project-edit','Project settings','settings'],['duplicate-project','Duplicate project','copy'],['sharing','Shared projects','refresh-cw'],['import','Import plans','file-plus-2'],['import-range','Import selected pages','layers'],['blank-sheet','New blank sheet','file'],...(clipboard&&canvas?[['paste','Paste measurements','copy']]:[]),[p().locked?'unlock':'lock',p().locked?'Unlock project':'Lock project','lock-keyhole'],['grants','Agent access','link'],['theme','Switch appearance','moon'],['reload','Reload saved changes','refresh-cw'],['help','Keyboard shortcuts','keyboard']]))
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
    if(op==='zoom'){close();return canvas.zoomTo(Number(fields.zoom))}
    if(op==='blank'){
      const [width,height]={17:[1700,1100],36:[3600,2400],a3:[1654,1169]}[fields.size]
      const art=document.createElement('canvas')
      art.width=width;art.height=height
      const ctx=art.getContext('2d')
      ctx.fillStyle='white';ctx.fillRect(0,0,width,height)
      return addPages([{name:fields.name,src:art.toDataURL(),width,height,ppi:100,text:'',words:[]}])
    }
    if(['share-scale','exchange','import-pages'].includes(op)){
      const ids=new FormData(f).getAll('page').map(Number)
      if(!ids.length)throw Error('Select at least one sheet.')
      if(op==='import-pages')return addPages(ids.map(i=>stagedPages[i]))
      if(op==='exchange')return downloadProject(step({op,ids}).project)
      if(confirm('Recalculate measurements and clear scale verification on the selected sheets?'))return change({op,sheet:Number(sheet),ids})
      return
    }
    if(op==='location'||op==='transform')return change({op:op==='location'?'assign':op,ids:selected(),fields})
    if(op==='tiles'){
      const {layout}=step({op,id:view.selected,fields})
      close()
      $('#tile-grid')?.remove()
      const grid=document.createElementNS('http://www.w3.org/2000/svg','g')
      grid.id='tile-grid'
      for(const cut of [false,true]){
        const lines=layout.cells.filter(c=>c.cut===cut).map(c=>`M${c.x},${c.y}h${c.w}v${c.h}h-${c.w}Z`)
        const path=document.createElementNS(grid.namespaceURI,'path')
        path.setAttribute('d',lines.join(''))
        path.setAttribute('stroke',cut?'#d75c19':'#125ebf')
        path.setAttribute('fill',cut?'#ef931033':'#4175ee11')
        path.setAttribute('vector-effect','non-scaling-stroke')
        grid.append(path)
      }
      grid.style.pointerEvents='none'
      $('#drawing').append(grid)
      $('.inspect').innerHTML=`<strong>${layout.whole} whole · ${layout.cut} cut</strong><span>${layout.area.toFixed(2)} ${p().unit}²</span>${button('tiles','Adjust','sliders-horizontal')}${button('clear','Done','check')}`
      decorate($('.inspect'))
      return
    }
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
  if(el.id==='all-pages'){for(const box of modal.querySelectorAll('[name=page]'))box.checked=el.checked;return}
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
    await importFiles(files,el.id==='replacement'?replacing:0,el.id==='rangefiles')
  })
})
document.addEventListener('keydown',e=>{
  if(modal.open||busy||e.target.matches('input,select,textarea,[contenteditable]'))return
  if(e.key==='Enter'&&!e.target.closest('button'))return canvas?.finish()
  if(e.key==='Backspace'&&canvas?.back())return
  if(e.key==='Escape'&&canvas?.cancel())return
  const cmd=e.metaKey||e.ctrlKey
  const map=cmd?{z:e.shiftKey?'redo':'undo',y:'redo',d:'duplicate',f:'find',p:'print',s:'save-package',o:'projects',a:'select-all',x:'cut',c:'copy',v:'paste'}:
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
