import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, expect } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { createChatHost } from '../desktop/chat-host.mjs'

const pause = () => new Promise(resolve => setTimeout(resolve, 5))

test('native chat connects, sends a disclosed proposal and rejects stale drafts', async () => {
  let revision = 1, body, approvals = [], proposalCalls = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    body = await request.json()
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
    const started = await call('custom-endpoint', {name:'Synthetic',protocol:'chat',url:`http://127.0.0.1:${server.port}/v1/chat/completions`,model:'fake',api_key:'secret'})
    expect(started.chat.busy).toBe(true)
    expect((await done()).chat.profileId).toBeTruthy()
    expect(chat.profiles[0].sessionOnly).toBe(true)
    const sent = await call('send', {draft:'Create a draft',propose:'yes'})
    expect(sent.chat.busy).toBe(true)
    const result = await done()
    expect(result.project).toEqual({draft:true})
    expect(result.summary).toBe('Draft summary')
    expect(chat.messages[1].text).toBe('Draft summary')
    expect(proposalCalls).toBe(1)
    expect(approvals[1][0]).toContain('draft proposal')
    expect(JSON.stringify(body)).toContain('Synthetic project and strict JSON schema')
    expect(chat.messages).toHaveLength(2)
    expect(JSON.stringify(chat)).not.toContain('secret')
    await call('send', {draft:'Another',propose:'yes'})
    for (let i=0; i<200 && proposalCalls < 2; i++) await pause()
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
