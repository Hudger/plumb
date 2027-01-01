import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createAssistant } from '../desktop/assistant.cjs'
import { openStore } from '../desktop/store.cjs'
import { engine } from '../platform/engine.mjs'
import { courtyard } from '../tests/fixtures/courtyard.mjs'
import { maxOffset } from '../tests/fixtures/control-points.mjs'

if (process.argv.length !== 3 || process.argv[2] !== '--send-synthetic') {
  console.error('Opt in with --send-synthetic to send two fictional sheets to gpt-6-luna via Codex. Up to six requests at max reasoning. Account usage applies.')
  process.exit(2)
}

const model = 'gpt-6-luna'
const dir = mkdtempSync(join(tmpdir(),'plumb-survey-'))
const run = engine(await Bun.file('target/plumb.wasm').arrayBuffer())
const store = openStore(join(dir,'plumb.sqlite'))
const {project, assets, question, expected} = courtyard()
const saved = store.create(project,assets)
const assistant = createAssistant({
  userData:dir, store, run, codexPath:process.env.PLUMB_CODEX || undefined,
  confirm:async (title,detail) => {
    if (title!=='Send these drawings for a full takeoff?') return false
    console.log(title,detail)
    return true
  }
})
const operation = (op,options={})=>assistant.operate(op,{id:randomUUID(),projectId:saved.id,...options})
try {
  const profile = await operation('subscription',{model})
  const reply = await operation('send',{
    profileId:profile.id,rev:saved.rev,sheet:1,bid:0,question,
    full:true,includeContext:true,propose:true,vision:true,range:'1-2',progress:console.log
  })
  if (!reply?.project) throw Error('No reviewable measurements.')
  if (store.read(saved.id).project.marks.length) throw Error('Saved project changed during preview.')
  console.log(reply.thread.messages.at(-1).receipt,reply.summary)
  const preview = reply.project
  const file = join(dir,'review.plumb')
  await Bun.write(file,JSON.stringify({format:'plumb/1',project:preview,assets}))
  console.log('Synthetic preview copy only:',file)
  let pass=true
  for (const sheet of expected.sheets) {
    const report = run({project:preview,view:{tab:'takeoff',sheet:sheet.sheet}}).report
    for (const [name,truth] of Object.entries(sheet.lines)) {
      const measured=report.lines.find(l=>l.condition===truth.condition)?.qty ?? 0
      const error=Math.abs(measured/truth.qty-1)
      console.log(`Sheet ${sheet.sheet} ${name}: ${measured.toFixed(2)} / ${truth.qty} ${truth.unit} · ${(100*error).toFixed(2)}% error`)
      if (error>(name==='Tree'?0:0.03)) pass=false
    }
  }
  const total=run({project:preview,view:{tab:'takeoff',sheet:0}}).report.total
  const diff=Math.abs(total/expected.totalCents-1)
  console.log(`Total: $${(total/100).toFixed(2)} / $${(expected.totalCents/100).toFixed(2)} · ${(100*diff).toFixed(2)}% error. No saved marks.`)
  const offset=maxOffset(preview)
  console.log('Largest control point offset:',(offset*12).toFixed(2),'inches')
  if (!pass || diff>0.02 || offset>0.25) throw Error('Review the differences: require exact counts, lengths and areas within 3%, total within 2%, and control points within 3 inches.')
} finally {
  assistant.close()
  store.close()
}
