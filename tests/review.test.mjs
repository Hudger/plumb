import {test} from 'bun:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {engine} from '../platform/engine.mjs'
import {scopeSections} from '../platform/scope.mjs'

test('review sections preserve long notes and whole conditions within the native helper limit',()=>{
  const notes='壁🏗'.repeat(800)
  const conditions=Array.from({length:55},(_,i)=>({name:`Wall ${i} `+'立'.repeat(40),kind:'area',material:98765}))
  const sections=scopeSections({notes,conditions,client:'Not included'})
  assert.ok(sections.length>4)
  for(const s of sections)assert.ok(Buffer.byteLength(s)<=2000)
  assert.equal(sections.join('').replaceAll(' · ',''),notes+conditions.map(c=>c.name+' (area)').join(''))
  assert.deepEqual(scopeSections({notes:'  ',conditions:[]}),[])
})

test('grouped summary shows scoped measurements without repeating the entire condition price',()=>{
  const run=engine(readFileSync(new URL('../target/plumb.wasm',import.meta.url)))
  const {project}=run({action:{op:'sample'}})
  const summary=group=>run({project,view:{tab:'summary',group}}).body
  assert.match(summary('condition'),/\$4,995\.51/)
  for(const group of ['sheet','area','type'])assert.doesNotMatch(summary(group),/\$4,995\.51/)
  assert.match(summary('area'),/129\.92/)
})
