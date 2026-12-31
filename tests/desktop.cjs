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
      const pixels=image.toBitmap()
      const {width,height}=image.getSize()
      let ink=0
      for(let y=130;y<height-65;y++)for(let x=325;x<width;x++){
        const i=4*(y*width+x)
        if(pixels[i]<90&&pixels[i+1]<90&&pixels[i+2]<90)ink++
      }
      assert.ok(ink>5000,'Missing plan artwork: '+ink+' ink pixels')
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
      await click('select[name=overlay]')
      for(const keyCode of ['Home','Down','Enter']){
        wc.sendInputEvent({type:'keyDown',keyCode});wc.sendInputEvent({type:'keyUp',keyCode})
      }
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
      console.log('PASS: document, PDF, estimate, trace, count, undo/redo, history, overlay, review, reload, layers, arc, repeat and project copy',out)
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
