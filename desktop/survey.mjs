import { drawingImage } from './search.mjs'

// The Blood engine drives the turn. Relay only the requested I/O, never
// the opaque state, previous drawings, or local summary to the endpoint.
export async function survey({store, run, record, params, profile, adapter, confirm, request, signal, guard, progress}) {
  const {project,rev}=record
  const {projectId,bid}=params
  const yes=value=>value===true?'yes':'no'
  let fields={event:'start',range:params.range,question:params.question,
    includeContext:yes(params.includeContext),propose:yes(params.propose),vision:yes(params.vision),
    adapter:yes(!!adapter),model:profile.model,provider:profile.name,url:profile.url,protocol:profile.protocol}
  let image,rows
  for (;;) {
    guard()
    const id=store.read(projectId).rev
    if (id!==rev) throw Error('The project changed. No takeoff was applied. Reopen the latest revision.')
    const output=run({project,action:{op:'survey-step',bid,id,fields},rows})
    rows=undefined
    if (output.error) throw Error(output.error)
    const effect=JSON.parse(output.body)
    const {state,kind,detail,question,receipt}=effect
    if (effect.progress) progress(effect.progress)
    switch (kind) {
      case 'confirm':
        if (!await confirm('Send these drawings for a full takeoff?',detail,'Send drawings')) return
        fields={event:'approved',state}
        break
      case 'raster':
        image=await drawingImage(store,projectId,project.sheets[effect.page-1],signal,data=>{rows=data})
        fields={event:'image',state}
        break
      case 'request':
        try {
          const result=await request({messages:[{role:'user',text:question}],context:detail,image,
            ...(effect.effort?{effort:effect.effort}:{})})
          fields={event:'answer',answer:result.text,state}
        } catch (error) {
          fields={event:error?.code==='CODEX_TIMEOUT'?'timeout':'failed',state}
        }
        break
      case 'done':
        return {project:output.project,summary:detail,notes:effect.notes,review:effect.review,receipt,question,
          pages:receipt.pages,calls:receipt.calls}
      default: throw Error('Unknown drawing request.')
    }
  }
}