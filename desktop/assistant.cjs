'use strict'
const path=require('node:path')
const {openChats}=require('./chat-store.cjs')
const {catalog,logo}=require('./catalog.cjs')
const {ask}=require('./transport.cjs')
const {createCodex}=require('./codex.cjs')

const byteCount=value=>Buffer.byteLength(value,'utf8')
const shortModel=value=>{const id=String(value??'').trim();return id.length>128?id.slice(0,128):id}
const count=value=>Number.isSafeInteger(value)&&value>=0?value:0

// Keep complete recent pairs; a single oversized answer never crowds out
// the current question. Attached figures are intentionally not persisted.
function recent(history,question,context){
  if(typeof question!=='string'||!question.trim()||byteCount(question)>8000)throw Error('Enter a question of up to 8,000 UTF-8 bytes.')
  const messages=[{role:'user',text:question.trim()}]
  let bytes=byteCount(question)+byteCount(context)
  if(bytes>24000)throw Error('Select less context for this question.')
  for(let i=history.length-2;i>=0&&messages.length<11;i-=2){
    const user=history[i],assistant=history[i+1]
    // A full takeoff ends the prior context. Its local summary includes pricing.
    if(assistant.receipt?.mode==='survey')break
    bytes+=byteCount(user.text)+byteCount(assistant.text)
    if(bytes>24000)break
    messages.unshift({role:'user',text:user.text},{role:'assistant',text:assistant.text})
  }
  return messages
}

function createAssistant({userData,safeStorage,openExternal,confirm,store,run,codexPath,adapter}){
  const data=openChats({filename:path.join(userData,'conversations.sqlite'),safeStorage})
  const codex=createCodex({executable:codexPath,openExternal})
  let active,disposed=false,catalogTask
  const cancel=()=>active?.controller.abort()
  const close=()=>{disposed=true;cancel();data.close()}
  async function operate(op,params={},delta=()=>{}){
    if(disposed)throw Error('Chat is closed.')
    const {projectId,profileId,threadId}=params
    if(op==='cancel'){
      if(active?.id===params.id)cancel()
      return
    }
    if(op==='catalog'){
      catalogTask??=catalog().catch(error=>{catalogTask=null;throw error})
      return catalogTask
    }
    if(op==='logo')return logo(params.providerId)
    if(op==='list'){
      store.read(projectId)
      return {profiles:data.profiles(),threads:data.threads(projectId)}
    }
    if(op==='read'){store.read(projectId);return data.read(projectId,threadId)}
    if(active)throw Error('Wait for the current reply or stop it first.')
    if(typeof params.id!=='string'||!/^[0-9a-f-]{36}$/.test(params.id))throw Error('Invalid request.')
    const task={id:params.id,controller:new AbortController()}
    const {signal}=task.controller
    active=task
    const guard=()=>{
      if(disposed||active!==task||signal.aborted)throw Error('Request stopped.')
    }
    try{
      if(op==='remove-thread'){
        const thread=data.read(projectId,threadId)
        if(!await confirm('Remove this local conversation?',thread.title,'Remove'))return
        guard()
        data.removeThread(projectId,threadId)
        return true
      }
      if(op==='remove-profile'){
        const profile=data.profiles().find(p=>p.id===profileId)
        if(!profile)throw Error('Profile not found.')
        if(!await confirm('Disconnect this profile?',`${profile.name} · ${profile.model}\nLocal conversations stay on this device.`,'Disconnect'))return
        guard()
        data.removeProfile(profileId)
        return true
      }
      if(op==='disconnect'){
        if(!await confirm('Disconnect ChatGPT from Plumb?','This removes subscription profiles from Plumb only. Codex stays signed in.','Disconnect'))return
        guard()
        for(const p of data.profiles())if(p.protocol==='codex')data.removeProfile(p.id)
        return true
      }
      if(op==='save-profile'){
        const p=params.profile
        if(!['messages','responses','chat'].includes(p?.protocol))throw Error('Select a supported endpoint type.')
        let url
        try{url=new URL(p.url)}catch{throw Error('Enter a complete provider endpoint.')}
        if(url.username||url.password||url.hash||url.search)throw Error('Keep credentials out of the endpoint URL.')
        if(!await confirm('Connect this model?',`Messages will be sent to ${url.origin}\nEndpoint: ${url.pathname}\nModel: ${p.model}\n${p.api_key?'Your API key will be used only for this endpoint. ':''}Verify the address and your provider’s pricing before you continue.`,'Save profile'))return
        guard()
        return data.addProfile({...p,url:url.href})
      }
      if(op==='connect'||op==='login'||op==='subscription'){
        const status=op==='login'?await codex.login({signal}):await codex.status()
        guard()
        if(!status.connected)throw Error('No ChatGPT sign-in found. Choose browser sign-in to connect.')
        const models=await codex.models()
        guard()
        if(!models.length)throw Error('No models available for this account.')
        if(op!=='subscription')return {models,plan:status.plan}
        if(!models.some(m=>m.id===params.model))throw Error('Select an available subscription model.')
        return data.profiles().find(p=>p.protocol==='codex'&&p.model===params.model)||
          data.addProfile({name:'ChatGPT',model:params.model,protocol:'codex',url:'',api_key:''})
      }
      if(op!=='send')throw Error('Unknown assistant action.')
      const profile=data.credentials(profileId)
      if(profile.sessionOnly&&!profile.key)throw Error('Reconnect this profile. The previous session key is no longer available.')
      const thread=threadId?data.read(projectId,threadId):null
      if(thread&&thread.profileId!==profileId)throw Error('Start a new chat to switch providers.')
      if(thread&&thread.messages.length>=200)throw Error('Start a new conversation to continue.')
      const record=store.read(projectId)
      if(record.rev!==params.rev)throw Error('Reload the latest project before asking.')
      if (params.full === true) {
        if (!params.includeContext || !params.propose || !params.vision) throw Error('Choose full takeoff and allow drawing review for this request.')
        if (adapter && profile.protocol !== 'codex') throw Error('Full takeoff requires a direct vision endpoint or a vision-capable subscription model.')
        recent([],params.question,'')
        const {survey}=await import('./survey.mjs')
        guard()
        const result=await survey({store,run,record,params,profile,confirm,signal,guard,progress:params.progress || (()=>{}),
          request: input=>profile.protocol==='codex'
            ?codex.send({...input,model:profile.model,signal,...(profile.model==='gpt-6-luna'?{effort:'max'}:{})})
            :ask({...input,profile,signal})})
        guard()
        if (!result) return
        if (store.read(projectId).rev!==record.rev) throw Error('The project changed. Request a new takeoff.')
        const receipt={mode:'survey',historyCount:0,rev:record.rev,sheet:0,model:shortModel(profile.model),pages:result.pages,calls:result.calls}
        const updated=data.append({projectId,threadId:threadId||'',profileId,user:params.question.trim(),assistant:result.summary,receipt})
        if (result.project.marks.length===record.project.marks.length) return {thread:updated}
        return {thread:updated,project:result.project,summary:result.summary,surveyPages:result.pages,surveyNotes:result.notes}
      }
      let context='',image
      const vision=params.vision===true
      if(vision && (!params.propose || !params.includeContext))throw Error('Enable takeoff drafting and sharing before attaching a drawing.')
      if(vision && adapter && profile.protocol!=='codex')throw Error('The configured text adapter does not accept images. Use local room tracing or a vision-capable subscription model.')
      if(params.includeContext===true||params.propose===true){
        const sheet=vision && record.project.sheets.find(p=>p.id===params.sheet)
        if(vision && (!sheet?.verified || !(sheet.scale>0)))throw Error('Verify the drawing scale before asking for a visual takeoff.')
        const result=run({project:record.project,action:{op:params.propose?'takeoff-context':'chat-context',sheet:params.sheet,bid:params.bid,fields:vision?{vision:'yes'}:{}}})
        if(result.error||!result.body)throw Error('Open a verified, editable sheet with a matching condition.')
        context=result.body
        const title=vision?'Send the entire base drawing to this vision model?':params.propose?'Share project context to request a draft proposal?':'Share these quantities with the model?'
        const disclosure=vision?`Sheet ${sheet.id}: ${JSON.stringify(sheet.name)} · revision ${record.rev}\nOne reduced PNG of the whole base sheet, including printed names, notes and title block. No overlays or other sheets. Image processing may incur provider charges.\n\n`:''
        if(!await confirm(title,`${profile.name} · ${profile.model}\n${profile.url||'ChatGPT via Codex'}\n\n${disclosure}${context}\n\nThis context, your question and recent conversation will be sent. ${params.propose?'The model response is an unapproved draft for your review.':'No drawings or project files.'}`,vision?'Send drawing':'Send'))return
        guard()
        if(store.read(projectId).rev!==record.rev)throw Error('The quantities changed. Reload and review them again.')
        if(vision){
          const {drawingImage}=await import('./search.mjs')
          guard()
          image=await drawingImage(store,projectId,sheet,signal)
          guard()
          if(store.read(projectId).rev!==record.rev)throw Error('The sheet changed. Review it again.')
        }
      }
      const messages=recent(thread?.messages||[],params.question,context)
      const onDelta=chunk=>{if(!disposed&&active===task&&!signal.aborted)delta({id:task.id,text:chunk})}
      let result
      try{
        result=profile.protocol==='codex'
          ?await codex.send({model:profile.model,messages,context,signal,onDelta,image})
          :await ask({profile,messages,context,signal,adapter,image})
      }catch(error){
        guard()
        if(profile.protocol==='codex')throw Error('ChatGPT could not complete this turn. Check Codex sign-in and model availability.')
        throw Error('Provider request failed. Check the endpoint, key and model. No retry was sent.')
      }
      guard()
      if(store.read(projectId).rev!==record.rev)throw Error('The project changed while the model was answering. Ask again with current figures.')
      let proposal
      if(params.propose){
        proposal=run({project:record.project,action:{op:'propose',sheet:params.sheet,bid:params.bid,fields:{json:result.text,...(vision?{vision:'yes'}:{})}}})
        if(proposal.error||!proposal.project)throw Error(proposal.error||'The model did not return a valid proposal.')
      }
      const mode=vision?'drawing':params.propose===true?'geometry':params.includeContext===true?'quantities':'chat'
      const receipt={mode,historyCount:messages.length-1,rev:mode==='chat'?0:count(record.rev),sheet:mode==='chat'?0:count(params.sheet),model:shortModel(profile.model)}
      const updated=data.append({projectId,threadId:threadId||'',profileId,user:params.question.trim(),assistant:proposal?.body||result.text,receipt})
      return {thread:updated,inputTokens:result.inputTokens,outputTokens:result.outputTokens,historyCount:messages.length-1,...(proposal?{project:proposal.project,summary:proposal.body||''}:{})}
    }finally{
      if(active===task)active=undefined
    }
  }
  return {operate,cancel,close}
}
module.exports={createAssistant,recent}
