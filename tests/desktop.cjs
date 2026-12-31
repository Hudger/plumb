'use strict'
const {app}=require('electron')
const fs=require('node:fs')
const path=require('node:path')
const os=require('node:os')
const assert=require('node:assert/strict')
const home=fs.mkdtempSync(path.join(os.tmpdir(),'plumb-desktop-'))
app.setPath('userData',home)
const out=process.env.PLUMB_SCREENSHOTS||home
fs.mkdirSync(out,{recursive:true})
const watchdog=setTimeout(()=>{ console.error('Desktop did not complete'); app.exit(1) },65000)
app.once('browser-window-created',(_event,win)=>{
  const wc=win.webContents
  wc.on('console-message',e=>{ if(e.level==='error') console.error('renderer:',e.message.slice(0,300)) })
  wc.on('render-process-gone',(_,d)=>console.error('process gone:',d.reason))
  wc.on('unresponsive',()=>console.error('unresponsive'))
  wc.on('did-fail-load',(_,n,msg)=>{console.error('Load failed',n,msg);app.exit(1)})
  const query=source=>wc.executeJavaScript(source)
  const settle=async()=>query('document.fonts.ready.then(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true)))))')
  const wait=async predicate=>query(`new Promise((resolve,reject)=>{
    const start=performance.now()
    function check(){
      if(${predicate}) return resolve(true)
      if(performance.now()-start>8000) return reject(Error('State not reached: '+document.body.innerText.slice(-450)))
      setTimeout(check,50)
    }
    check()
  })`)
  const selector=css=>`document.querySelector(${JSON.stringify(css)})`
  const shown=css=>wait(`${selector(css)}?.getClientRects().length`)
  const shot=async name=>{
    if(name==='takeoff'||name==='overlay'){
      await query("document.querySelector('#base').decode().then(()=>true)")
      await wait("!document.querySelector('#hint').innerText.includes('Loading')")
      await settle()
    }
    await settle()
    const image=await wc.capturePage()
    if(name==='takeoff'){
      // Isolate the actual plan: neither colored marks nor toolbar labels
      // should make a blank image pass. Sample the visible paper at any DPI.
      const rect=await query(`(()=>{
        const p=document.querySelector('#paper').getBoundingClientRect()
        const s=document.querySelector('#stage').getBoundingClientRect()
        document.querySelector('#drawing').style.visibility='hidden'
        const x=Math.ceil(Math.max(s.x,p.x)),y=Math.ceil(Math.max(s.y,p.y))
        return {x,y,width:Math.floor(Math.min(p.right,s.right)-x),height:Math.floor(Math.min(p.bottom,s.bottom)-y)}
      })()`)
      await settle()
      const paper=await wc.capturePage(rect)
      await query("document.querySelector('#drawing').style.visibility=''")
      const pixels=paper.toBitmap(),{width,height}=paper.getSize()
      assert.ok(width>=420&&height>=290,'Plan viewport too small')
      const ink=[0,0,0,0]
      for(let y=0;y<height;y++)for(let x=0;x<width;x++){
        const i=4*(y*width+x)
        if(pixels[i]<165&&pixels[i+1]<165&&pixels[i+2]<165)ink[2*(y>=height/2)+(x>=width/2)]++
      }
      const density=ink.map(n=>n*4/(width*height))
      console.log('Base plan ink by quadrant',width,height,density)
      assert.ok(density.every(d=>d>.012&&d<.4),'Missing or obscured drawing: '+density)
    }
    fs.writeFileSync(path.join(out,name+'.png'),image.toPNG())
    console.log(name,image.getSize())
  }
  const press=(x,y)=>{
    const point={x:Math.round(x),y:Math.round(y)}
    wc.sendInputEvent({type:'mouseMove',...point})
    wc.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...point})
    wc.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...point})
  }
  const click=async css=>{
    await shown(css)
    const pos=await query(`(()=>{const el=${selector(css)}; el.scrollIntoView({block:'nearest'});const r=el.getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()`)
    press(...pos)
    await settle()
  }
  const choose=action=>click(`[data-action="${action}"]`)
  const exportFile=async(action,ext)=>{
    const target=path.join(home,'export.'+ext)
    const saved=new Promise((resolve,reject)=>{
      wc.session.once('will-download',(_event,item)=>{
        if(!item.getFilename().endsWith('.'+ext)){
          item.cancel()
          reject(Error('Unexpected file type: '+item.getFilename()))
          return
        }
        item.setSavePath(target)
        item.once('done',(_e,state)=>state==='completed'?resolve():reject(Error('Download '+state)))
      })
    })
    await choose('export')
    await click('dialog [data-action="'+action+'"]')
    await saved
    return fs.readFileSync(target)
  }
  const pdf=async name=>{
    const data=Buffer.from(await query('window.plumb.pdf().then(data=>Array.from(data))'))
    assert.equal(data.subarray(0,5).toString(),'%PDF-')
    assert.ok(data.length>10000)
    fs.writeFileSync(path.join(out,name+'.pdf'),data)
    console.log(name,'PDF',data.length,'bytes')
  }
  const draw=async(x,y)=>{
    const xy=await query(`(()=>{const r=document.querySelector('#paper').getBoundingClientRect();return [r.left+r.width*${x}/1200,r.top+r.height*${y}/840]})()`)
    press(...xy)
    await settle()
  }
  wc.once('did-finish-load',async()=>{
    try{
      assert.equal(wc.getURL(),'plumb://app/index.html')
      console.log('Loaded',win.isVisible(),await query('[document.readyState,document.body.innerText.slice(0,140),!!window.plumb]'))
      win.show()
      win.focus()
      await wait("document.querySelector('#base')?.naturalWidth>0")
      console.log('Image ready')
      await shot('takeoff')
      await pdf('takeoff')
      assert.equal(await query("document.querySelectorAll('[data-mark]').length"),14)
      await choose('batch')
      await choose('scan')
      await draw(309,154);await draw(331,176)
      await shown('[data-action="apply-symbols"]')
      const matches=await query("document.querySelectorAll('#drawing [aria-checked=true]').length")
      assert.ok(matches>=3,'Expected repeated symbols, found '+matches)
      console.log('Symbol candidates',matches)
      await choose('apply-symbols')
      await wait(`document.querySelectorAll('[data-mark]').length===${14+matches}`)
      await choose('undo')
      await wait("document.querySelectorAll('[data-mark]').length===14")
      await choose('tab:estimate')
      await shown('.rp')
      await shot('estimate')
      await pdf('estimate')
      const csv=await exportFile('csv','csv')
      assert.match(csv.toString(),/White oak/)
      assert.match(csv.toString(),/\$18,670\.59/)
      assert.equal((await exportFile('pdf','pdf')).subarray(0,5).toString(),'%PDF-')
      const portable=await exportFile('save-package','plumb')
      const bundle=JSON.parse(portable)
      assert.equal(bundle.format,'plumb/1')
      assert.equal(bundle.project.marks.length,14)
      assert.equal(Object.keys(bundle.assets).length,3)
      assert.deepEqual(Object.keys(bundle).sort(),['assets','format','project'])
      console.log('Exports saved: CSV, PDF and portable project',portable.length,'bytes')
      await choose('tab:summary')
      await shown('.rp details')
      await click('.rp summary')
      await shown('[data-action="trace"]')
      await shot('summary')
      await choose('trace')
      await shown('.inspect')
      await choose('clear')
      await choose('tool:count')
      await shown('.toolbar .active')
      const mid=await query(`(()=>{const r=document.querySelector('#stage').getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()`)
      press(...mid)
      await wait("document.querySelectorAll('[data-mark]').length===15")
      await choose('undo')
      await wait("document.querySelectorAll('[data-mark]').length===14")
      await choose('redo')
      await wait("document.querySelectorAll('[data-mark]').length===15")
      await choose('history')
      await shown('dialog [data-action="diff"]')
      await click('dialog [data-action="diff"]')
      await shown('[data-action="restore"]')
      await shot('history')
      await choose('close')
      await choose('compare')
      await shown('select[name=overlay]')
      // Native select popups on macOS run outside the renderer event queue.
      await query("document.querySelector('select[name=overlay]').value='2'")
      await wait("document.querySelector('select[name=overlay]').value==='2'")
      await click('dialog button[type=submit]')
      await wait("document.querySelector('#compare')?.hidden===false")
      await shot('overlay')
      await choose('tab:review')
      await shown('.rp')
      await shot('review')
      const reloaded=new Promise(resolve=>wc.once('did-finish-load',resolve))
      wc.reload();await reloaded
      await wait("document.querySelectorAll('[data-mark]').length===15")
      await choose('toggle-layer')
      await wait("document.querySelectorAll('[data-mark]').length===8")
      await choose('toggle-layer')
      await wait("document.querySelectorAll('[data-mark]').length===15")
      await choose('batch')
      await choose('curve:arc')
      await choose('arc')
      await draw(320,250);await draw(342,234);await draw(367,249)
      await wait("document.querySelectorAll('[data-mark]').length===16")
      await choose('batch')
      await choose('tool:group')
      await draw(281,203);await draw(392,296)
      await click('[data-action="place"][data-id="2"]')
      await wait("document.querySelector('#base')?.naturalWidth>0")
      await draw(324,255)
      await wait("document.querySelectorAll('[data-mark]').length===1")
      await choose('undo')
      await wait("document.querySelectorAll('[data-mark]').length===0")
      await choose('more')
      await choose('duplicate-project')
      await wait("document.title.includes('Copy') && document.querySelector('#base')?.naturalWidth>0")
      await choose('projects')
      await choose('new-rates')
      await shown('dialog select[name=unit]:disabled')
      await click('dialog button[type=submit]')
      await shown('.blank')
      assert.equal(await query("document.querySelectorAll('.condition').length"),5)
      assert.equal(await query("document.querySelectorAll('.sheet').length"),0)
      await choose('projects')
      await choose('new')
      await click('dialog button[type=submit]')
      await wait("!document.querySelector('dialog').open && !document.querySelector('.condition')")
      await query(`(()=>{
        const bytes=Uint8Array.from(atob('${portable.toString('base64')}'),c=>c.charCodeAt(0))
        const transfer=new DataTransfer()
        transfer.items.add(new File([bytes],'restored.plumb',{type:'application/json'}))
        const file=document.querySelector('#bundle')
        file.files=transfer.files
        file.dispatchEvent(new Event('change',{bubbles:true}))
      })()`)
      await wait("document.querySelectorAll('[data-mark]').length===14 && document.querySelector('#base')?.naturalWidth>0")
      assert.match(await query("document.querySelector('.sum').innerText"),/\$18,670\.59/)
      console.log('Portable project reopened with matching measurements, artwork and price')
      console.log('PASS: document, PDF, estimate, trace, count, undo/redo, history, overlay, review, reload, layers, arc, repeat, project copy, rate template and blank project',out)
      clearTimeout(watchdog)
      app.quit()
    }catch(error){
      console.error(error)
      console.error(await query('document.body.innerText.slice(0,500)'))
      await shot('failure')
      app.exit(1)
    }
  })
})
require('../desktop/main.cjs')
