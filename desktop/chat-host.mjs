import { randomUUID } from 'node:crypto'
import { createAssistant } from './assistant.cjs'
import { Resvg } from '@resvg/resvg-js'

async function providerIcon(assistant, provider) {
  try {
    const data = await assistant.operate('logo', { providerId: provider.id })
    if (!data) return null
    const svg = Buffer.from(data.split(',')[1], 'base64')
    const image = new Resvg(svg, { fitTo:{ mode:'width',value:48 }, font:{ loadSystemFonts:false } })
    if (image.imagesToResolve().length || !(image.height>0 && image.height<=96)) return null
    return { name:`provider-${provider.id}`, png:[...image.render().asPng()] }
  } catch { return null }
}

function selectConversation(view, profileId, thread, fresh = false) {
  const threadId = thread?.id || ''
  if (fresh || view.threadId !== threadId || view.profileId !== profileId) {
    view.includeContext = false
    if (fresh || view.threadId || threadId) view.draft = ''
  }
  view.profileId = profileId
  view.modelId = view.profiles.find(p => p.id === profileId)?.model || ''
  view.threadId = threadId
  view.messages = thread?.messages || []
  view.screen = 'chat'
}

// The native client sends the current view with every request. Only completed
// work belonging to that project may be applied to it by a later poll.
export function createChatHost({ userData, store, run, confirm, openExternal }) {
  const assistant = createAssistant({ userData, store, run, confirm, openExternal, adapter: process.env.PLUMB_CHAT || undefined, codexPath:process.env.PLUMB_CODEX || undefined })
  let job = null, closed = false, providers = [], subscriptionModels = []
  const text = x => x == null ? '' : String(x)
  const rate = value => Number.isFinite(value) ? `$${value}/M` : ''
  const model = m => ({ id:text(m.id), name:text(m.name || m.id), context:m.context ? `${m.context.toLocaleString('en-US')} context` : '', input:rate(m.input), output:rate(m.output), reasoning:m.reasoning ? 'Reasoning' : '' })
  const list = async (id, chat) => {
    const value = await assistant.operate('list', { projectId: id })
    chat.profiles = value.profiles
    const q = (chat.threadQuery || '').toLowerCase()
    chat.threads = value.threads.filter(t => t.title.toLowerCase().includes(q))
    if (!chat.profileId && !chat.threadId && chat.profiles.length) {
      chat.profileId = chat.profiles[0].id
      chat.includeContext = false
    }
  }
  function display(chat) {
    const q = ((chat.screen === 'models' ? chat.modelQuery : chat.providerQuery) || '').toLowerCase()
    let all = providers
    if (subscriptionModels.length) all = [{ id: 'codex', name: 'ChatGPT', protocol: 'codex', url: '', models: subscriptionModels }, ...all]
    if (chat.screen === 'models' && chat.providerId) all = all.filter(p => p.id === chat.providerId)
    // Filter the full catalog before building the visible native rows.
    const choices = chat.screen === 'models'
    let remaining = choices ? 80 : 60
    chat.providers = []
    for (const p of all) {
      if (!choices && !`${p.name} ${p.id}`.toLowerCase().includes(q)) continue
      const models = choices ? p.models.filter(m => `${m.name} ${m.id}`.toLowerCase().includes(q)).slice(0,remaining).map(model) : []
      if (choices && !models.length) continue
      chat.providers.push({ id:p.id, name:p.name, protocol:p.protocol||'', url:p.url||'', modelCount:p.models.length, models })
      remaining -= choices ? models.length : 1
      if (!remaining) { chat.status='Showing the first matches. Search to narrow results.'; break }
    }
  }
  function start(req, chat, work, status) {
    if (job) throw Error('Wait for the current request or stop it first.')
    const task = { id: randomUUID(), projectId: req.id, rev: req.rev, sheet:req.sheet, bid:req.bid, done: false, cancelled: false, status }
    job = task
    chat.busy = true; chat.error = ''; chat.status = status
    Promise.resolve().then(() => task.cancelled || closed ? undefined : work(task)).then(result => {
      if (!task.cancelled && !closed) { task.result = result; task.done = true }
    }, error => {
      if (!task.cancelled && !closed) { task.error = error?.message || 'Request failed.'; task.done = true }
    })
    return { chat }
  }
  async function handle(req) {
    const chat = structuredClone(req.chat || {})
    const fields = req.fields || {}, verb = req.argument, index = req.index || 0
    const reply = { chat }
    if (closed) return { chat, error: 'Chat is closed.' }
    try {
      if (job && job.projectId !== req.id) {
        job.cancelled = true
        await assistant.operate('cancel', { id: job.id })
        job = null
        chat.busy = false
        chat.status = ''
      }
      for (const key of ['draft', 'providerQuery', 'modelQuery', 'threadQuery']) if (typeof fields[key] === 'string') chat[key] = fields[key]
      if (fields.includeContext === 'yes' || fields.includeContext === 'no') chat.includeContext = fields.includeContext === 'yes'
      if (verb === 'poll') {
        if (!job || job.projectId !== req.id) { chat.busy = false; return reply }
        if (!job.done) { chat.busy = true; chat.status = job.status || chat.status; return reply }
        const task = job; job = null; chat.busy = false; chat.status = ''
        if (task.error) { chat.error = task.error; reply.error = task.error; return reply }
        if (task.result?.project && (req.sheet!==task.sheet || req.bid!==task.bid)) throw Error('The sheet or bid changed. Request a new draft.')
        const current = () => store.read(req.id).rev === task.rev && req.rev === task.rev
        if (task.result?.project && !current()) throw Error('The project changed. Ask again to create a current draft.')
        const next = task.result?.project ? structuredClone(chat) : chat
        if (task.result?.apply) await task.result.apply(next)
        if (task.result?.badges) reply.badges=task.result.badges
        if (task.result?.project) {
          if (!current()) throw Error('The project changed. Ask again to create a current draft.')
          reply.chat = next
          reply.project = task.result.project; reply.summary = task.result.summary
          if (task.result.surveyPages) {
            reply.surveyPages = task.result.surveyPages
            reply.surveyNotes = task.result.surveyNotes
          }
        }
        return reply
      }
      if (verb === 'stop' || verb === 'cancel') {
        if (job && job.projectId === req.id) { job.cancelled = true; assistant.operate('cancel', { id: job.id }); job = null }
        chat.busy = false; chat.status = ''; return reply
      }
      if (job) { chat.busy = true; chat.status = job.status || chat.status; return reply }
      chat.error = ''; chat.status = ''
      const params = { projectId: req.id, id: randomUUID() }
      if (verb === 'filter') {
        if (chat.screen === 'history') await list(req.id, chat)
        else if (chat.screen === 'providers' || chat.screen === 'models') display(chat)
        return reply
      }
      if (verb === 'send') return start(req, chat, async task => {
        const result = await assistant.operate('send', { ...params, id: task.id, profileId: chat.profileId, threadId: chat.threadId || '', rev: req.rev, sheet: req.sheet, bid: req.bid, question: chat.draft || '', includeContext: !!chat.includeContext, propose: fields.propose === 'yes', vision: fields.vision === 'yes',
          full: fields.full === 'yes', range: fields.surveyRange,
          progress: status => { if (job===task && !task.cancelled) task.status=status }
        })
        if (!result) return {}
        return { project: result.project, summary: result.summary, surveyPages:result.surveyPages, surveyNotes:result.surveyNotes, apply: async view => { view.threadId = result.thread.id; view.messages = result.thread.messages; view.draft = ''; await list(req.id, view) } }
      }, fields.full === 'yes' ? 'Preparing selected sheets…' : fields.vision === 'yes' ? 'Requesting a takeoff from the drawing…' : fields.propose === 'yes' ? 'Requesting a takeoff…' : chat.includeContext ? 'Requesting a reply with project quantities…' : 'Requesting a reply…')
      if (['open-providers','tab-providers','open-models','provider-models'].includes(verb)) {
        if (verb === 'provider-models') chat.providerId = chat.providers?.[index]?.id || ''
        if (verb === 'open-models') chat.providerId = ''
        chat.screen = ['open-models','provider-models'].includes(verb) ? 'models' : 'providers'
        if (!providers.length) return start(req, chat, async () => {
          const found = await assistant.operate('catalog')
          const badges = (await Promise.all(found.slice(0,10).filter(p=>!p.offline).map(p=>providerIcon(assistant,p)))).filter(Boolean)
          return { badges, apply: async view => { providers = found; await list(req.id, view); display(view) } }
        }, ['open-models','provider-models'].includes(verb) ? 'Loading models…' : 'Loading providers…')
        await list(req.id, chat); display(chat); return reply
      }
      if (verb === 'model-select') {
        const choices = (chat.providers || []).flatMap(p => (p.models || []).map(m => ({p,m})))
        const selected = choices[index]; if (!selected) throw Error('Select a model.')
        const {p,m} = selected
        if (p.id === 'codex') return start(req, chat, async task => {
          const profile = await assistant.operate('subscription', { ...params, id: task.id, model: m.id })
          return { apply: async view => { await list(req.id, view); selectConversation(view, profile.id) } }
        }, 'Loading models…')
        const existing = (chat.profiles || []).find(x => x.model === m.id && x.protocol === p.protocol && x.url === p.url)
        if (existing) selectConversation(chat, existing.id)
        else { chat.presets = { name: p.name, protocol: p.protocol, url: p.url, model: m.id }; chat.screen = 'custom' }
        return reply
      }
      if (verb === 'custom-endpoint') return start(req, chat, async task => {
        const profile = await assistant.operate('save-profile', { ...params, id: task.id, profile: { name: fields.name ?? chat.presets?.name ?? '', protocol: fields.protocol ?? chat.presets?.protocol ?? '', url: fields.url ?? chat.presets?.url ?? '', model: fields.model ?? chat.presets?.model ?? '', api_key: fields.api_key ?? '' } })
        return { apply: async view => { if (profile) { await list(req.id, view); selectConversation(view, profile.id) } } }
      }, 'Saving profile…')
      if (verb === 'signin-existing' || verb === 'signin-browser') return start(req, chat, async task => {
        const result = await assistant.operate(verb === 'signin-browser' ? 'login' : 'connect', { ...params, id: task.id })
        return { apply: async view => { subscriptionModels = result.models; view.signedIn = true; view.screen = 'models'; view.providerId = 'codex'; display(view) } }
      }, verb === 'signin-browser' ? 'Waiting for ChatGPT sign-in…' : 'Connecting ChatGPT…')
      if (verb === 'profile-delete' || verb === 'thread-delete' || verb === 'signout') {
        const target = verb === 'profile-delete' ? chat.profiles?.[index]?.id : chat.threads?.[index]?.id
        if (verb !== 'signout' && !target) throw Error('Select an item.')
        const status = verb === 'profile-delete' ? 'Removing profile…' : verb === 'thread-delete' ? 'Removing conversation…' : 'Disconnecting ChatGPT…'
        return start(req, chat, async task => {
          const removed = await assistant.operate(verb === 'profile-delete' ? 'remove-profile' : verb === 'thread-delete' ? 'remove-thread' : 'disconnect', { ...params, id: task.id, profileId: target, threadId: target })
          if (!removed) return {}
          return { apply: async view => {
            const current = view.profiles.find(p => p.id === view.profileId)
            const deleted = verb === 'thread-delete' ? view.threadId === target
              : verb === 'signout' ? current?.protocol === 'codex' : view.profileId === target
            await list(req.id, view)
            if (verb === 'signout') { view.signedIn = false; subscriptionModels = [] }
            if (deleted) {
              const fallback = view.profiles.find(p => p.id === view.profileId) || view.profiles[0]
              selectConversation(view, fallback?.id || '', null, true)
            }
          } }
        }, status)
      }
      if (verb === 'thread-open') {
        const target = chat.threads?.[index]; if (!target) throw Error('Select a conversation.')
        const thread = await assistant.operate('read', { projectId: req.id, threadId: target.id })
        selectConversation(chat, thread.profileId, thread)
        return reply
      }
      if (verb === 'profile-use') { const p = chat.profiles?.[index]; if (!p) throw Error('Select a connection.'); selectConversation(chat, p.id); return reply }
      if (verb === 'new-thread') {
        const profile = chat.profiles.find(p => p.id === chat.profileId) || chat.profiles[0]
        selectConversation(chat, profile?.id || '', null, true)
        return reply
      }
      if (verb === 'suggestion') { chat.draft = ['Summarize the quantities and totals in this estimate.','Check this estimate for missing rates.','Review the current scope for gaps or unpriced work.'][index] || ''; return reply }
      if (verb === 'open-custom') { chat.presets = {name:'',protocol:'responses',url:'',model:''}; chat.screen = 'custom'; return reply }
      if (verb === 'back' || verb === 'tab-chat') chat.screen = 'chat'
      else if (verb === 'tab-history') { chat.screen = 'history'; await list(req.id, chat) }
      else if (verb === 'list' || verb === 'init') { await list(req.id, chat) }
      else throw Error('Unknown chat action.')
      return reply
    } catch (error) { chat.busy = false; chat.status = ''; chat.error = error?.message || 'Chat request failed.'; return { chat, error: chat.error } }
  }
  return { handle, close() { if (!closed) { closed = true; if (job) job.cancelled = true; assistant.close(); job = null } } }
}
