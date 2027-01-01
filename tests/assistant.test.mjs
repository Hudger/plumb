import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, chmodSync } from 'node:fs'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { createChatHost } from '../desktop/chat-host.mjs'

const { createAssistant, recent } = createRequire(import.meta.url)('../desktop/assistant.cjs')
const posixTest = process.platform === 'win32' ? test.skip : test
const pause = () => new Promise(resolve => setTimeout(resolve, 5))

test('native chat connects, sends a disclosed proposal and rejects stale drafts', async () => {
  let revision = 1, body, approvals = [], proposalCalls = 0
  const bodies = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    body = await request.json()
    bodies.push(body)
    return Response.json({ choices: [{ message: { content: '{"items":[]}' } }] })
  } })
  const host = createChatHost({
    userData: mkdtempSync(join(tmpdir(),'plumb-chat-test-')),
    store: { read: () => ({ rev: revision, project: { id: 'synthetic' } }) },
    run: ({ action }) => {
      if (action.op === 'takeoff-context') return { body: 'Synthetic project and strict JSON schema' }
      if (action.op === 'propose') { proposalCalls++; expect(action.fields.json).toBe('{"items":[]}'); return { project: { draft: true }, body: 'Draft summary' } }
      throw Error('unexpected operation')
    },
    confirm: async (...args) => { approvals.push(args); return true }, openExternal: async () => {},
  })
  let chat = { screen:'chat', profiles:[], threads:[], messages:[], providers:[], draft:'' }
  const call = async (argument, fields = {}, rev = revision) => {
    const result = await host.handle({ op:'chat', argument, id:'synthetic-project', rev, sheet:1, bid:1, index:0, fields, chat })
    chat = result.chat
    return result
  }
  const done = async () => { for (let i=0; i<200; i++) { await pause(); const r = await call('poll'); if (!r.chat.busy) return r } throw Error('timed out') }
  try {
    await call('init')
    chat.includeContext=true
    const started = await call('custom-endpoint', {name:'Synthetic',protocol:'chat',url:`http://127.0.0.1:${server.port}/v1/chat/completions`,model:'fake',api_key:'secret'})
    expect(started.chat.busy).toBe(true)
    expect(started.chat.status).toBe('Saving profile…')
    expect((await done()).chat.profileId).toBeTruthy()
    expect(chat.includeContext).toBe(false)
    expect(chat.profiles[0].sessionOnly).toBe(true)
    const sent = await call('send', {draft:'Create a draft',propose:'yes'})
    expect(sent.chat.busy).toBe(true)
    expect(sent.chat.status).toBe('Requesting a takeoff…')
    const result = await done()
    expect(result.project).toEqual({draft:true})
    expect(result.summary).toBe('Draft summary')
    expect(result.chat.busy).toBe(false)
    expect(result.chat.status).toBe('')
    expect(chat.messages[1].text).toBe('Draft summary')
    expect(chat.messages[1].receipt).toEqual({mode:'geometry',historyCount:0,rev:1,sheet:1,model:'fake'})
    expect(proposalCalls).toBe(1)
    expect(approvals[1][0]).toContain('draft proposal')
    expect(JSON.stringify(body)).toContain('Synthetic project and strict JSON schema')
    expect(chat.messages).toHaveLength(2)
    expect(JSON.stringify(chat)).not.toContain('secret')
    await call('send', {draft:'Another',propose:'yes'})
    for (let i=0; i<200 && proposalCalls < 2; i++) await pause()
    const historyBody = bodies.at(-1)
    expect(historyBody.messages).toHaveLength(5)
    for (const message of historyBody.messages) expect(Object.keys(message).sort()).toEqual(['content','role'])
    expect(historyBody.messages.some(message => message.content === 'Create a draft')).toBe(true)
    expect(historyBody.messages.some(message => message.content === 'Draft summary')).toBe(true)
    expect(historyBody.messages.at(-1).content).toBe('Another')
    expect(JSON.stringify(historyBody)).not.toContain('receipt')
    expect(JSON.stringify(historyBody)).not.toContain('historyCount')
    revision = 2
    const stale = await done()
    expect(stale.project).toBeUndefined()
    expect(stale.error).toContain('project changed')
    expect(stale.chat.draft).toBe('Another')
    expect(stale.chat.messages).toEqual(result.chat.messages)
    await call('send', {draft:'Same drawing?',propose:'yes'})
    for (let i=0; i<200 && proposalCalls<3; i++) await pause()
    const moved=await host.handle({argument:'poll',id:'synthetic-project',rev:revision,sheet:2,bid:1,chat})
    expect(moved.project).toBeUndefined()
    expect(moved.error).toContain('sheet or bid')
    expect(moved.chat.draft).toBe('Same drawing?')
  } finally { host.close(); server.stop(true) }
})

test('cancelled removals keep the active destination; disconnected history stays local', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'plumb-disconnect-'))
  const { openChats } = createRequire(import.meta.url)('../desktop/chat-store.cjs')
  const db = openChats({filename:join(userData,'conversations.sqlite')})
  const profile = model => db.addProfile({name:model,model,protocol:'chat',url:'http://127.0.0.1:8312/v1/chat/completions'})
  const a = profile('a'), b = profile('b'), c = profile('c')
  const subscription = db.addProfile({name:'Subscription',model:'sub',protocol:'codex'})
  const save = p => db.append({projectId:'job',threadId:'',profileId:p.id,user:p.name,assistant:'Local answer'})
  const first = save(a), other = save(c), subscribed = save(subscription)
  db.close()
  let approve = false
  const host = createChatHost({userData,store:{read:()=>({rev:1})},confirm:async()=>approve})
  let chat = {screen:'chat',signedIn:true}
  async function act(argument, id, fields={}) {
    const choices = argument.startsWith('profile-') ? chat.profiles : chat.threads
    const index = id ? choices.findIndex(t=>t.id===id) : 0
    expect(index).toBeGreaterThanOrEqual(0)
    for(let n=0;n<100;n++) {
      const res = await host.handle({id:'job',rev:1,argument:n?'poll':argument,index,chat,fields:n?{}:fields})
      expect(res.error).toBeUndefined()
      chat=res.chat
      if(!chat.busy)return
      await pause()
    }
    throw Error('Request did not settle')
  }
  try {
    await act('init')
    await act('thread-open',first.id)
    chat.includeContext=true
    chat.draft='Only for A'
    await act('thread-delete',first.id)
    await act('profile-delete',a.id)
    await act('custom-endpoint',null,{name:'Cancelled',protocol:'chat',model:'x',url:'https://example.org/chat'})
    await act('signout')
    expect(chat.signedIn).toBe(true)
    approve=true
    await act('thread-delete',other.id)
    await act('profile-delete',c.id)
    expect(chat).toMatchObject({profileId:a.id,threadId:first.id,includeContext:true,draft:'Only for A'})
    await act('profile-delete',a.id)
    expect(chat).toMatchObject({profileId:b.id,threadId:'',messages:[],draft:'',includeContext:false})
    await act('thread-open',first.id)
    expect(chat.messages[1].text).toBe('Local answer')
    expect(chat.profileId).toBe(a.id)
    expect(chat.profiles.some(p=>p.id===a.id)).toBe(false)
    await act('new-thread')
    expect(chat).toMatchObject({profileId:b.id,threadId:'',messages:[],includeContext:false})
    await act('thread-open',subscribed.id)
    chat.includeContext=true
    await act('signout')
    expect(chat).toMatchObject({profileId:b.id,threadId:'',messages:[],signedIn:false,includeContext:false})
    await act('thread-open',first.id)
    await act('thread-delete',first.id)
    expect(chat).toMatchObject({threadId:'',messages:[],profileId:b.id})
  } finally {host.close()}
})

test('recent history strips receipts before any provider or adapter sees a turn', () => {
  const history = [
    { role: 'user', text: 'first' },
    { role: 'assistant', text: 'answer', receipt: { mode: 'chat', historyCount: 0, rev: 0, sheet: 0, model: 'short' } },
  ]
  const messages = recent(history, 'next', '')
  expect(messages).toEqual([
    { role: 'user', text: 'first' },
    { role: 'assistant', text: 'answer' },
    { role: 'user', text: 'next' },
  ])
  for (const message of messages) expect(Object.keys(message).sort()).toEqual(['role', 'text'])
  expect(JSON.stringify(messages)).not.toContain('receipt')
  expect(JSON.stringify(messages)).not.toContain('historyCount')
})

test('completed chat and quantities replies persist structured receipts without leaking them outbound', async () => {
  const revision = 4
  const bodies = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    bodies.push(await request.json())
    return Response.json({ choices: [{ message: { content: 'Answer' } }] })
  } })
  const host = createChatHost({
    userData: mkdtempSync(join(tmpdir(), 'plumb-chat-test-')),
    store: { read: () => ({ rev: revision, project: { sheets: [] } }) },
    run: ({ action }) => {
      if (action.op === 'chat-context') return { body: 'Area: 40 ft².' }
      throw Error('unexpected operation')
    },
    confirm: async () => true, openExternal: async () => {},
  })
  let chat = { screen: 'chat', profiles: [], threads: [], messages: [], providers: [], draft: '' }
  const call = async (argument, fields = {}) => {
    const result = await host.handle({ op: 'chat', argument, id: 'p', rev: revision, sheet: 3, bid: 1, index: 0, fields, chat })
    chat = result.chat
    return result
  }
  const done = async () => { for (let i = 0; i < 200; i++) { await pause(); const r = await call('poll'); if (!r.chat.busy) return r } throw Error('timed out') }
  try {
    await call('init')
    await call('custom-endpoint', { name: 'Synthetic', protocol: 'chat', url: `http://127.0.0.1:${server.port}/v1/chat/completions`, model: 'demo-model' })
    await done()
    const sent = await call('send', { draft: 'Hello there' })
    expect(sent.chat.status).toBe('Requesting a reply…')
    await done()
    expect(chat.messages).toHaveLength(2)
    expect(chat.messages[1].receipt).toEqual({ mode: 'chat', historyCount: 0, rev: 0, sheet: 0, model: 'demo-model' })
    const quantities = await call('send', { draft: 'Which rooms make up the floor?', includeContext: 'yes' })
    expect(quantities.chat.status).toBe('Requesting a reply with project quantities…')
    await done()
    expect(chat.messages).toHaveLength(4)
    expect(chat.messages[3].receipt).toEqual({ mode: 'quantities', historyCount: 2, rev: 4, sheet: 3, model: 'demo-model' })
    const payload = bodies.at(-1)
    expect(payload.messages).toHaveLength(5)
    for (const message of payload.messages) expect(Object.keys(message).sort()).toEqual(['content', 'role'])
    expect(payload.messages.some(message => message.content === 'Hello there')).toBe(true)
    expect(payload.messages.some(message => message.content === 'Answer')).toBe(true)
    expect(payload.messages.at(-1).content).toBe('Which rooms make up the floor?')
    expect(JSON.stringify(payload)).not.toContain('receipt')
    expect(JSON.stringify(payload)).not.toContain('historyCount')
    const reopened = await call('thread-open', {}, 0)
    expect(reopened.chat.messages).toEqual(chat.messages)
    expect(reopened.chat.messages[1].receipt).toEqual({ mode: 'chat', historyCount: 0, rev: 0, sheet: 0, model: 'demo-model' })
    expect(reopened.chat.messages[3].receipt).toEqual({ mode: 'quantities', historyCount: 2, rev: 4, sheet: 3, model: 'demo-model' })
  } finally { host.close(); server.stop(true) }
})

test('drawing takeoffs record their approved sheet and revision in the reply receipt', async () => {
  const { createCanvas } = await import('@napi-rs/canvas')
  const canvas = createCanvas(16, 16)
  const context = canvas.getContext('2d')
  context.fillStyle = 'white'; context.fillRect(0, 0, 16, 16)
  const image = canvas.toDataURL('image/png')
  const bodies = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    bodies.push(await request.json())
    return Response.json({ choices: [{ message: { content: '{"items":[]}' } }] })
  } })
  const store = {
    read: () => ({ rev: 9, project: { sheets: [{ id: 2, verified: true, scale: 2, asset: 'base', name: 'Synthetic sheet' }] } }),
    asset: () => ({ src: image }),
  }
  const assistant = createAssistant({
    userData: mkdtempSync(join(tmpdir(), 'plumb-chat-test-')),
    store, confirm: async () => true, openExternal: async () => {},
    run: ({ action }) => {
      if (action.op === 'takeoff-context') return { body: 'Synthetic coordinates' }
      if (action.op === 'propose') return { project: { draft: true }, body: 'Draft summary' }
      throw Error('unexpected operation')
    },
  })
  try {
    const profile = await assistant.operate('save-profile', { id: randomUUID(), profile: { name: 'Vision', protocol: 'chat', url: `http://127.0.0.1:${server.port}/v1/chat/completions`, model: 'vision-model', api_key: '' } })
    const result = await assistant.operate('send', { id: randomUUID(), projectId: 'p', profileId: profile.id, rev: 9, sheet: 2, bid: 0, question: 'Outline the courts', includeContext: true, propose: true, vision: true })
    expect(result.thread.messages[1].receipt).toEqual({ mode: 'drawing', historyCount: 0, rev: 9, sheet: 2, model: 'vision-model' })
    expect(bodies).toHaveLength(1)
    expect(bodies[0].messages.at(-1).content.at(-1).type).toBe('image_url')
    expect(JSON.stringify(bodies[0])).not.toContain('receipt')
  } finally { assistant.close(); server.stop(true) }
})

posixTest('adapter turns receive only role and text history without receipts', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'plumb-chat-test-'))
  const dir = mkdtempSync(join(tmpdir(), 'plumb-chat-adapter-'))
  const capture = join(dir, 'capture.json')
  const adapter = join(dir, 'adapter')
  writeFileSync(adapter, `#!${process.execPath}
const fs = require('node:fs')
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => { input += chunk })
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(capture)}, input)
  process.stdout.write(JSON.stringify({ ok: true, text: 'Adapter answer', inputTokens: 2, outputTokens: 1 }))
})
`)
  chmodSync(adapter, 0o755)
  const assistant = createAssistant({
    userData, adapter,
    store: { read: () => ({ rev: 1, project: {} }) },
    run: () => ({}), confirm: async () => true, openExternal: async () => {},
  })
  try {
    const profile = await assistant.operate('save-profile', { id: randomUUID(), profile: { name: 'Adapter', protocol: 'chat', url: 'https://example.test/v1/chat/completions', model: 'adapter-model', api_key: '' } })
    const first = await assistant.operate('send', { id: randomUUID(), projectId: 'p', profileId: profile.id, rev: 1, sheet: 1, bid: 0, question: 'First question' })
    expect(first.thread.messages[1].receipt).toEqual({ mode: 'chat', historyCount: 0, rev: 0, sheet: 0, model: 'adapter-model' })
    const second = await assistant.operate('send', { id: randomUUID(), projectId: 'p', threadId: first.thread.id, profileId: profile.id, rev: 1, sheet: 1, bid: 0, question: 'Second question' })
    expect(second.historyCount).toBe(2)
    expect(second.thread.messages[3].receipt).toEqual({ mode: 'chat', historyCount: 2, rev: 0, sheet: 0, model: 'adapter-model' })
    const payload = JSON.parse(readFileSync(capture, 'utf8'))
    expect(payload.messages).toEqual([
      { role: 'user', text: 'First question' },
      { role: 'assistant', text: 'Adapter answer' },
      { role: 'user', text: 'Second question' },
    ])
    for (const message of payload.messages) expect(Object.keys(message).sort()).toEqual(['role', 'text'])
    expect(JSON.stringify(payload)).not.toContain('receipt')
    expect(JSON.stringify(payload)).not.toContain('historyCount')
  } finally { assistant.close() }
})

test('cancelling an in-flight provider reply writes no message or receipt', async () => {
  let delay = false, started, release
  const startedPromise = new Promise(resolve => { started = resolve })
  const blocked = new Promise(resolve => { release = resolve })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    await request.json()
    if (delay) { started(); await blocked }
    return Response.json({ choices: [{ message: { content: 'Reply' } }] })
  } })
  const userData = mkdtempSync(join(tmpdir(), 'plumb-chat-test-'))
  const store = { read: () => ({ rev: 2, project: {} }) }
  const make = () => createChatHost({ userData, store, run: () => ({}), confirm: async () => true, openExternal: async () => {} })
  let host = make()
  let chat = { screen: 'chat', profiles: [], threads: [], messages: [], providers: [], draft: '' }
  const call = async (argument, fields = {}) => {
    const result = await host.handle({ op: 'chat', argument, id: 'p', rev: 2, sheet: 1, bid: 0, index: 0, fields, chat })
    chat = result.chat
    return result
  }
  const done = async () => { for (let i = 0; i < 200; i++) { await pause(); const r = await call('poll'); if (!r.chat.busy) return r } throw Error('timed out') }
  try {
    await call('init')
    await call('custom-endpoint', { name: 'Synthetic', protocol: 'chat', url: `http://127.0.0.1:${server.port}/v1/chat/completions`, model: 'fake' })
    await done()
    await call('send', { draft: 'First question' })
    await done()
    expect(chat.messages[1].receipt).toEqual({ mode: 'chat', historyCount: 0, rev: 0, sheet: 0, model: 'fake' })
    const saved = chat.messages
    delay = true
    const pending = await call('send', { draft: 'Second question' })
    expect(pending.chat.status).toBe('Requesting a reply…')
    await startedPromise
    const stopped = await call('stop')
    expect(stopped.chat.busy).toBe(false)
    expect(stopped.chat.status).toBe('')
    release()
    await pause(); await pause()
    const polled = await call('poll')
    expect(polled.chat.busy).toBe(false)
    expect(polled.chat.messages).toEqual(saved)
    host.close()
    host = make()
    chat = { screen: 'chat', profiles: [], threads: [], messages: [], providers: [], draft: '' }
    await call('init')
    expect(chat.threads).toHaveLength(1)
    await call('thread-open', {}, 0)
    expect(chat.messages).toEqual(saved)
  } finally { release?.(); host.close(); server.stop(true) }
})

test('stopping a pending disclosure prevents sending and publishing late work', async () => {
  let release, confirms = 0, sent = 0
  const server = Bun.serve({hostname:'127.0.0.1', port:0, fetch() { sent++; return Response.json({}) }})
  const host = createChatHost({ userData:mkdtempSync(join(tmpdir(),'plumb-chat-test-')),
    store:{read:()=>({rev:1,project:{}})}, run:()=>({body:'synthetic'}), openExternal:async()=>{},
    confirm:async()=> { confirms++; return confirms === 1 ? true : await new Promise(resolve => { release = resolve }) } })
  let chat = {screen:'chat',profiles:[],threads:[],messages:[],providers:[]}
  const call = async (argument, fields={}) => { const r = await host.handle({argument,id:'p',rev:1,sheet:1,bid:0,index:0,fields,chat}); chat=r.chat; return r }
  try {
    await call('custom-endpoint',{name:'p',protocol:'chat',url:`http://127.0.0.1:${server.port}/v1/chat/completions`,model:'m'})
    for(let i=0;i<200 && chat.busy;i++){await pause(); await call('poll')}
    expect(chat.profileId).toBeTruthy()
    await call('send',{draft:'question',includeContext:'yes'})
    for(let i=0;i<200 && !release;i++) await pause()
    expect(release).toBeDefined()
    await call('stop'); release(true); await pause()
    expect((await call('poll')).chat.busy).toBe(false)
    expect(sent).toBe(0)
    expect(chat.messages).toHaveLength(0)
  } finally { host.close(); server.stop(true) }
})

test('switching projects cancels a pending confirmation without leaking its result', async () => {
  let release
  const host = createChatHost({ userData:mkdtempSync(join(tmpdir(),'plumb-chat-test-')),
    store:{read:()=>({rev:1,project:{}})}, run:()=>({}), openExternal:async()=>{},
    confirm:()=>new Promise(resolve => { release = resolve }) })
  const chat = {screen:'custom', profiles:[],threads:[],messages:[],providers:[]}
  const request = (id, argument, view, fields={}) => host.handle({id,argument,chat:view,fields,index:0,rev:1})
  try {
    const start = await request('one','custom-endpoint',chat,{name:'x',protocol:'chat',url:'https://example.com/v1/chat/completions',model:'m'})
    for(let i=0;i<200 && !release;i++) await pause()
    expect(release).toBeDefined()
    const switched = await request('two','init',chat)
    expect(switched.chat.busy).toBe(false)
    release(true); await pause()
    const later = await request('two','poll',switched.chat)
    expect(later.chat.profiles).toHaveLength(0)
    expect(start.chat.busy).toBe(true)
  } finally { host.close() }
})

test('catalog navigation and search use displayed indexes', async () => {
  const fetch = globalThis.fetch
  globalThis.fetch = async () => new Response('', { status: 503 })
  const host = createChatHost({ userData:mkdtempSync(join(tmpdir(),'plumb-chat-test-')),
    store:{read:()=>({rev:1,project:{}})}, run:()=>({}), openExternal:async()=>{}, confirm:async()=>true })
  let chat = {screen:'chat',profiles:[],threads:[],messages:[],providers:[],modelQuery:'',providerQuery:''}
  const call = async (argument, fields={}, index=0) => { const r = await host.handle({id:'p',argument,fields,index,chat,rev:1}); chat=r.chat; return r }
  try {
    expect((await call('open-providers')).chat.busy).toBe(true)
    for(let i=0;i<200 && chat.busy;i++){await pause(); await call('poll')}
    await call('filter',{providerQuery:'anthropic'})
    expect(chat.providers).toHaveLength(1)
    expect(chat.providers[0].id).toBe('anthropic')
    await call('provider-models')
    expect(chat.screen).toBe('models')
    await call('filter',{modelQuery:'haiku'})
    expect(chat.providers[0].models).toHaveLength(1)
    await call('model-select')
    expect(chat.screen).toBe('custom')
    expect(chat.presets.model).toContain('haiku')
    expect(chat.presets.protocol).toBe('messages')
  } finally { host.close(); globalThis.fetch = fetch }
})
