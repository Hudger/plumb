'use strict'
// Electron desktop integration test for plan import.
//
// Runs the real sandboxed renderer (plumb:// app) against a disposable
// userData profile, following tests/desktop.cjs. It dispatches the synthetic
// searchable multi-page PDF fixture (tests/fixtures/pages.pdf) into the
// hidden #files input as a browser File via DataTransfer, so the renderer's
// own change handler decodes it with pdfjs, saves the sheets and assets, and
// switches to the first imported sheet. The test then calibrates scale with
// the Scale tool, draws marks with sendInputEvent, reloads the renderer, and
// verifies the imported sheets, scale and marks persisted.
const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const assert = require('node:assert/strict')

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'plumb-import-desktop-'))
app.setPath('userData', home)
const out = process.env.PLUMB_SCREENSHOTS || home
fs.mkdirSync(out, { recursive: true })

const fixturePath = path.join(__dirname, 'fixtures', 'pages.pdf')
const fixtureBytes = fs.readFileSync(fixturePath)
assert.ok(fixtureBytes.length > 0, 'PDF fixture is empty')
const fixtureBase64 = fixtureBytes.toString('base64')

const watchdog = setTimeout(() => { console.error('Import desktop test did not complete'); app.exit(1) }, 120000)

app.once('browser-window-created', (_event, win) => {
  const wc = win.webContents
  wc.on('console-message', e => { if (e.level === 'error') console.error('renderer:', e.message.slice(0, 300)) })
  wc.on('render-process-gone', (_, d) => console.error('process gone:', d.reason))
  wc.on('unresponsive', () => console.error('unresponsive'))
  wc.on('did-fail-load', (_, n, msg) => { console.error('Load failed', n, msg); app.exit(1) })
  const query = source => wc.executeJavaScript(source)
  const settle = async () => query('document.fonts.ready.then(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true)))))')
  const wait = async (predicate, timeoutMs = 15000) => query(
    'new Promise((resolve,reject)=>{' +
    'const start=performance.now();' +
    'function check(){' +
    'try{if(' + predicate + ') return resolve(true)}catch(e){};' +
    'if(performance.now()-start>' + timeoutMs + ') return reject(Error("State not reached: "+document.body.innerText.slice(-600)));' +
    'setTimeout(check,50)}' +
    'check()})')
  const selector = css => 'document.querySelector(' + JSON.stringify(css) + ')'
  const shown = (css, timeoutMs) => wait(selector(css) + '&&' + selector(css) + '.getClientRects().length', timeoutMs)
  const shot = async name => {
    await settle()
    const image = await wc.capturePage()
    fs.writeFileSync(path.join(out, name + '.png'), image.toPNG())
    console.log(name, image.getSize())
  }
  const press = (x, y, clickCount = 1) => {
    const point = { x: Math.round(x), y: Math.round(y) }
    wc.sendInputEvent({ type: 'mouseMove', ...point })
    wc.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount, ...point })
    wc.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount, ...point })
  }
  const click = async css => {
    await shown(css)
    const pos = await query('(()=>{const el=' + selector(css) + '; el.scrollIntoView({block:"nearest"});const r=el.getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()')
    press(...pos)
    await settle()
  }
  const choose = action => click('[data-action="' + action + '"]')
  const keyPress = keyCode => {
    wc.sendInputEvent({ type: 'keyDown', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode })
  }
  const typeText = text => {
    for (const ch of text) wc.sendInputEvent({ type: 'char', keyCode: ch })
  }
  // Client points for fractions of the rendered sheet image. The imported
  // sheet is unrotated, so the #base rect maps linearly to sheet units.
  const sheetPoints = async fractions => {
    const rect = await query('(()=>{const r=document.querySelector("#base").getBoundingClientRect();return [r.left,r.top,r.width,r.height]})()')
    assert.ok(rect[2] > 0 && rect[3] > 0, 'sheet image has no size')
    return {
      rect,
      points: fractions.map(([fx, fy]) => ({ x: Math.round(rect[0] + fx * rect[2]), y: Math.round(rect[1] + fy * rect[3]) })),
    }
  }
  const sheetButtonCenter = async name => {
    const pos = await query(
      '(()=>{const els=[...document.querySelectorAll("[data-action=sheet]")];' +
      'const el=els.find(b=>b.textContent.includes(' + JSON.stringify(name) + '));' +
      'if(!el) return null;' +
      'el.scrollIntoView({block:"nearest"});const r=el.getBoundingClientRect();' +
      'return [Math.round(r.left+r.width/2),Math.round(r.top+r.height/2)]})()')
    assert.ok(pos, 'sheet button not found: ' + name)
    return pos
  }
  const readImported = () => query(
    '(async()=>{' +
    'const id=localStorage.getItem("last");' +
    'const rec=await window.plumb.read(id);' +
    'const sheets=rec.project.sheets.filter(s=>s.name.indexOf("pages.pdf#")===0);' +
    'const out=[];' +
    'for(const s of sheets){const a=await window.plumb.asset(id,s.asset);' +
    'out.push({id:s.id,name:s.name,width:s.width,height:s.height,ppi:s.ppi,scale:s.scale,verified:s.verified,' +
    'srcType:a&&a.src?a.src.slice(0,22):"",text:a?a.text:"",words:a&&Array.isArray(a.words)?a.words.map(w=>w.text):[]})}' +
    'return {id,rev:rec.rev,sheets:out,' +
    'marks:rec.project.marks.filter(m=>sheets.some(s=>s.id===m.sheet)).map(m=>({id:m.id,sheet:m.sheet,kind:m.kind,points:m.points}))};' +
    '})()')
  const importedReady = 'document.querySelector("#drawing")' +
    '&&document.querySelector("#drawing").getAttribute("viewBox").indexOf("0 0 1275")===0' +
    '&&document.querySelector("#base")&&document.querySelector("#base").naturalWidth>0' +
    '&&!document.querySelector("#modal").open'

  wc.once('did-finish-load', async () => {
    try {
      assert.equal(wc.getURL(), 'plumb://app/index.html')
      win.show()
      win.focus()
      await wait('document.querySelector("#base")&&document.querySelector("#base").naturalWidth>0')
      const baselineSheets = await query('document.querySelectorAll("[data-action=sheet]").length')
      console.log('Baseline sheets', baselineSheets, 'profile', home)

      // Real renderer import: browser File + DataTransfer into #files.
      const dispatched = await query(
        '(()=>{' +
        'const bin=atob(' + JSON.stringify(fixtureBase64) + ');' +
        'const bytes=new Uint8Array(bin.length);' +
        'for(let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);' +
        'const file=new File([bytes],"pages.pdf",{type:"application/pdf"});' +
        'const dt=new DataTransfer();dt.items.add(file);' +
        'const input=document.querySelector("#files");' +
        'input.files=dt.files;' +
        'input.dispatchEvent(new Event("change",{bubbles:true}));' +
        'return file.size})()')
      assert.equal(dispatched, fixtureBytes.length)
      await wait(importedReady, 60000)
      await settle()
      await shot('imported')

      const sheetCount = await query('document.querySelectorAll("[data-action=sheet]").length')
      assert.equal(sheetCount, baselineSheets + 3, 'import should add three sheets')

      let state = await readImported()
      assert.equal(state.sheets.length, 3)
      assert.deepEqual(state.sheets.map(s => s.name), ['pages.pdf#1', 'pages.pdf#2', 'pages.pdf#3'])
      for (const sheet of state.sheets) {
        assert.equal(sheet.width, 1275)
        assert.equal(sheet.height, 1650)
        assert.ok(sheet.ppi > 100, 'expected rendered ppi, got ' + sheet.ppi)
        assert.equal(sheet.srcType, 'data:image/png;base64,')
      }
      assert.ok(state.sheets[0].text.includes('PLUMB TEST PLAN'))
      assert.ok(state.sheets[0].words.includes('PLUMB'))
      assert.ok(state.sheets[1].text.includes('FLOOR PLAN'))
      assert.ok(state.sheets[1].text.includes('ROOM 101'))
      assert.ok(state.sheets[1].words.includes('ROOM') && state.sheets[1].words.includes('101'))
      assert.ok(state.sheets[2].text.includes('EXTERIOR ELEVATION'))
      assert.equal(await query('document.querySelectorAll("[data-mark]").length'), 0)
      const importedId = state.sheets[0].id
      console.log('Imported sheets', state.sheets.map(s => s.name + ' ' + s.width + 'x' + s.height + '@' + s.ppi))
      await click('.status [data-action="sheet-edit"]')
      await choose('read-sheet')
      await wait("document.querySelector('#sheet-suggestion')?.innerText.length>0")
      await shot('sheet-setup')
      await click('dialog [data-action="close"]')

      // Scale calibration: two points 50% of the sheet width apart, 10 ft.
      await choose('tool:scale')
      await shown('.toolbar .active')
      const cal = await sheetPoints([[0.25, 0.3], [0.75, 0.3]])
      press(cal.points[0].x, cal.points[0].y)
      await settle()
      press(cal.points[1].x, cal.points[1].y)
      await shown('form[data-op="scale"] input[name="distance"]')
      await shot('scale-form')
      await click('form[data-op="scale"] input[name="distance"]')
      assert.equal(await query('document.activeElement&&document.activeElement.name'), 'distance')
      typeText('10')
      await wait(selector('form[data-op="scale"] input[name="distance"]') + '.value==="10"')
      assert.equal(await query(selector('form[data-op="scale"] input[name="distance"]') + '.value'), '10')
      await query("document.querySelector('form[data-op=scale] select[name=verified]').value='yes'")
      await settle()
      await click('dialog button[type="submit"]')
      await wait("[...document.querySelectorAll('[data-action=\"tool:scale\"]')].some(b=>b.textContent.includes('Scale verified'))")
      const spanSheet = Math.abs(cal.points[1].x - cal.points[0].x) / (cal.rect[2] / 1275)
      const expectedScale = 10 / spanSheet
      state = await readImported()
      const scaled = state.sheets.find(s => s.id === importedId)
      assert.ok(scaled.scale > 0, 'scale was not set')
      assert.ok(Math.abs(scaled.scale - expectedScale) / expectedScale < 0.03,
        'scale ' + scaled.scale + ' != expected ' + expectedScale)
      assert.equal(scaled.verified, true)
      console.log('Scale calibrated', scaled.scale, 'expected', expectedScale)

      // Drawing on the imported, calibrated sheet: a count, then a line.
      await choose('tool:count')
      await shown('.toolbar .active')
      const countPt = await sheetPoints([[0.5, 0.45]])
      press(countPt.points[0].x, countPt.points[0].y)
      await wait('document.querySelectorAll("[data-mark]").length===1')
      await choose('tool:line')
      await shown('.toolbar .active')
      const linePts = await sheetPoints([[0.25, 0.6], [0.75, 0.6]])
      press(linePts.points[0].x, linePts.points[0].y)
      await settle()
      press(linePts.points[1].x, linePts.points[1].y)
      await settle()
      keyPress('Enter')
      await wait('document.querySelectorAll("[data-mark]").length===2')
      await shot('drawn')
      state = await readImported()
      assert.equal(state.marks.length, 2)
      assert.deepEqual(state.marks.map(m => m.kind).sort(), ['count', 'line'])
      assert.ok(state.marks.every(m => m.sheet === importedId))
      const line = state.marks.find(m => m.kind === 'line')
      assert.equal(line.points.length, 2)
      console.log('Drew marks', state.marks.map(m => m.kind + '@' + m.id))

      // Persistence across reload: same profile, project reopened from store.
      const reloaded = new Promise(resolve => wc.once('did-finish-load', resolve))
      wc.reload()
      await reloaded
      await wait('document.querySelector("#base")&&document.querySelector("#base").naturalWidth>0')
      press(...await sheetButtonCenter('pages.pdf#1'))
      await wait(importedReady, 30000)
      await wait('document.querySelectorAll("[data-mark]").length===2')
      assert.ok(await query("[...document.querySelectorAll('[data-action=\"tool:scale\"]')].some(b=>b.textContent.includes('Scale verified'))"))
      state = await readImported()
      assert.equal(state.sheets.length, 3)
      const persisted = state.sheets.find(s => s.id === importedId)
      assert.equal(persisted.verified, true)
      assert.ok(Math.abs(persisted.scale - expectedScale) / expectedScale < 0.03)
      assert.equal(state.marks.length, 2)
      await shot('reloaded')
      await choose('find')
      await query("document.querySelector('dialog input[name=query]').value='room 101'")
      await click('dialog .primary')
      await choose('hit')
      await shown('#stage .inspect')
      assert.match(await query("document.querySelector('.status').innerText"),/pages\.pdf#2/)
      assert.ok(await query("document.querySelectorAll('#drawing > rect').length>=2"))
      await shot('found')
      await choose('clear')
      await choose('zoom-menu')
      await choose('back-sheet')
      await wait('document.querySelectorAll("[data-mark]").length===2')
      await click('.status [data-action="sheet-edit"]')
      await choose('share-scale')
      await click('#all-pages')
      // The default confirmation remains cancel; accept this synthetic recalculation.
      await query('window.confirm = () => true; true')
      await click('dialog .primary')
      await wait("!document.querySelector('dialog').open")
      state=await readImported()
      assert.deepEqual(state.sheets.map(s=>s.verified),[true,false,false])
      assert.ok(state.sheets.every(s=>Math.abs(s.scale-persisted.scale)<1e-8))
      console.log('PASS: cross-word plan search, highlighted match, navigation history and scale transfer')
      console.log('PASS: pdf import (3 searchable sheets), scale calibration, count+line drawing, reload persistence', out)
      clearTimeout(watchdog)
      app.quit()
    } catch (error) {
      console.error(error)
      try { console.error(await query('document.body.innerText.slice(0,800)')) } catch {}
      try { await shot('failure') } catch {}
      app.exit(1)
    }
  })
})
require('../desktop/main.cjs')
