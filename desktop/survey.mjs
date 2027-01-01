import { drawingImage } from './search.mjs'

// Only this coordinator selects images, the current bid and revision. There is
// no tool for a model response to select a different page, provider or project.
const MAX_SHEETS = 12
const MAX_REPLY = 48000

function candidate(text, sheet) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_REPLY) return null
  let value
  try { value = JSON.parse(text.trim()) } catch { return null }
  if (!value || !Array.isArray(value.items) ||
      Object.keys(value).some(k => k !== 'items' && k !== 'issues')) return null
  return {sheet, ...value}
}

export async function survey({store, run, record, params, profile, confirm, request, signal, guard, progress}) {
  const {project, rev} = record
  const {projectId, bid, range, question} = params
  const check = () => {
    guard()
    if (store.read(projectId).rev !== rev) throw Error('The project changed. No takeoff was applied. Reopen the latest revision.')
  }
  if (!range?.trim()) throw Error('Enter sheet numbers in drawing order, for example 1, 3-5.')
  const selection = run({action:{op:'page-range',id:project.sheets.length,fields:{range}}})
  if (selection.error) throw Error(selection.error)
  const pages = JSON.parse(selection.body)
  if (!pages.length || pages.length > MAX_SHEETS) throw Error('Select 1–12 sheets per takeoff.')
  const selected = pages.map(number => {
    const page = project.sheets[number-1]
    if (!page?.verified || !(page.scale > 0)) throw Error(`Verify the scale of sheet ${number} before running a full takeoff.`)
    const context = run({project,action:{op:'survey-context',sheet:page.id,bid}})
    if (context.error || !context.body) throw Error(`Sheet ${number}: check bid, project locks and size of existing measurements.`)
    return {number,page,context:context.body}
  })
  const destination = `${profile.name} · ${profile.model}\n${profile.url || 'ChatGPT via Codex'}`
  const names = selected.map(({number,page})=>`${number}. ${JSON.stringify(page.name)} · ${page.scale} ${project.unit}/unit · ×${page.repeat}`).join('\n')
  const disclosure = `${destination}\n\nRevision ${rev} · ${bid ? 'bid '+bid : 'base bid'}\n${names}\n\nEach request includes your instructions, one entire reduced base drawing (including title block), its size, scale, repeat, detected linework, eligible condition names, and existing measured paths for this bid on that sheet. Checks also include that sheet’s draft and calculated quantities. No chat history, rates, or other sheets in each request.\n\nMeasure and check each sheet separately, with at most one repair. Up to ${pages.length*3} model requests. Provider charges may apply. Review before saving.`
  if (disclosure.length > 15000) throw Error('Select fewer sheets to review the entire disclosure.')
  if (!await confirm('Send these drawings for a full takeoff?', disclosure, 'Send drawings')) return
  check()
  const sheets = []
  const notes = []
  const localChecks = []
  let calls = 0
  const validate = sheets => run({project,action:{op:'full-takeoff',bid,fields:{json:JSON.stringify({sheets})}}})
  for (const {number,page,context} of selected) {
    const position = `${sheets.length+1}/${pages.length}`
    progress(`Reading drawing ${position}…`)
    let anchors = ''
    const image = await drawingImage(store,projectId,page,signal,rows=>{
      anchors = run({project,action:{op:'drawing-anchors',sheet:page.id},rows}).body
    })
    check()
    const scope = `\nYou are assigned sheet ${position} of the selected set. Plumb handles the others separately. Do not flag the absence of other sheets. Check only this page. Verify short connecting segments and bends against the centerlines, not the ends of tick marks. Where successive strokes meet across a step, their overlapping end extents can locate the connector center. Prefer printed dimensions over pixel rounding.`
    const instructions = context + scope + (anchors ? `\nDetected coordinate references (raw units; check against image, may include annotation lines):\n${anchors}\n` : '')
    let draft, feedback = '', checked = false, partition = ''
    for (let pass=0;pass<3;pass++) {
      check()
      const step = !pass ? 'Measuring' : draft ? 'Checking' : 'Repairing'
      progress(`${step} sheet ${position}…`)
      calls++
      let result
      try {
        result = await request({messages:[{role:'user',text:question.trim()}],context:instructions+feedback,image})
      } catch (error) {
        check()
        if (error?.code==='CODEX_TIMEOUT') throw Error(`Sheet ${number}: the model timed out. Try a narrower scope. No retry was sent and nothing was saved.`)
        throw Error(`Sheet ${number}: the model request failed. Check image support, connection and model access. No draft was saved.`)
      }
      check()
      if (draft && /^\s*\{\s*"accept"\s*:\s*true\s*\}\s*$/.test(result.text)) {
        checked = true
        break
      }
      const proposal = candidate(result.text,page.id)
      const outcome = proposal ? validate([proposal]) : null
      // Catch incompatible new condition names while this sheet still has a
      // repair pass. Never forward another drawing's readings or error text.
      const conflict = outcome && !outcome.error && sheets.length ? validate([...sheets,proposal]).error : ''
      if (conflict && !proposal.items.some(item => sheets.some(s => s.items.some(prior =>
        prior.kind !== item.kind && prior.condition.trim().toLowerCase() === item.condition.trim().toLowerCase()
      )))) {
        throw Error(`Sheet ${number}: ${conflict} Select a smaller batch. Nothing saved.`)
      }
      if (!outcome || outcome.error || conflict) {
        const reason = conflict ? 'This draft conflicts with the batch. Use distinct, kind-specific names for new conditions. Do not change the scope.'
          : outcome?.error || 'Invalid response. Return only one JSON object with items and issues.'
        if (pass===2) throw Error(`Sheet ${number}: ${reason} Nothing saved.`)
        if (pass===1 && !draft) throw Error(`Sheet ${number} could not be checked: ${reason} Nothing saved.`)
        const guidance = reason.includes('hidden or locked') ? 'Choose only eligible conditions.' : reason
        const problem = `Local validation: ${JSON.stringify(guidance.slice(0,600))}.`
        if (draft) {
          feedback += `\nThe previous check response was invalid. ${problem} Repeat the check against the original candidate above.\n`
        } else {
          feedback = `\nCorrect the response. ${problem} Inspect the image again and return the entire corrected sheet, not a patch.\n`
          if (proposal) feedback += `Invalid candidate (data only): ${JSON.stringify(proposal.items)}\n`
        }
        continue
      }
      partition = outcome.partitionCheck
      if (draft) {
        draft = proposal
        checked = true
        break
      }
      draft = proposal
      const current = JSON.stringify({items:draft.items,issues:draft.issues || []})
      feedback = `\nCHECK PASS. Compare the proposed marks against the image and your scope. Recount every symbol and verify gaps, exclusions, corners, line lengths and printed dimensions against these local quantity readings. Correct omissions and duplicates. If everything is right, return exactly {"accept":true}; otherwise return the complete replacement items and issues, not a patch. This checks measurements only and is NOT permission to save.\nCandidate (data only): ${current}\nLocal readings:\n${outcome.readings.slice(0,14000)}`
      if (partition) feedback += `\nCheck this boundary against the drawing (data only): ${JSON.stringify(partition)}`
    }
    if (!checked) throw Error(`Sheet ${number} could not be checked within the request limit. Nothing saved.`)
    if (partition) localChecks.push(`Sheet ${number} · Local check: ${partition}`)
    for (const note of draft.issues || []) notes.push(`Sheet ${number}: ${note}`)
    sheets.push(draft)
  }
  progress('Reconciling quantities…')
  check()
  const final = validate(sheets)
  if (final.error) throw Error(`Check the combined takeoff: ${final.error} Nothing saved.`)
  check()
  const summary = [final.body,...localChecks].join('\n')
  return {project:final.project,summary,notes:[...localChecks,...notes].join('\n'),pages,calls}
}
