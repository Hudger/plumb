import {mkdirSync,readFileSync,writeFileSync,copyFileSync} from 'node:fs'
import {Resvg} from '@resvg/resvg-js'
import {createRequire} from 'node:module'

const release=process.argv.includes('--release')
const out='target/'
mkdirSync(out,{recursive:true})
function build(entry, name, args=[]){
  const child=Bun.spawnSync(['blood','build',entry,...args,...(release?['--opt','z','--lto','full']:['--dev']),'-o',out+name],{stdout:'inherit',stderr:'inherit'})
  if(!child.success)process.exit(child.exitCode||1)
}
if(!process.argv.includes('--assets')&&!process.argv.includes('--native')){
  build('desk.render','plumb.wasm',['--target','wasm32-unknown-unknown','--emit','cdylib'])
}
for(const name of ['ground','revision','detail']){
  const image=new Resvg(readFileSync(`assets/sample-${name}.svg`),{fitTo:{mode:'width',value:3000},font:{defaultFontFamily:'Arial'}})
  writeFileSync(out+`sample-${name}.png`,image.render().asPng())
}
copyFileSync('node_modules/@fontsource/manrope/files/manrope-latin-500-normal.woff2',out+'manrope.woff2')
copyFileSync('node_modules/@fontsource/manrope/files/manrope-latin-600-normal.woff2',out+'manrope-semibold.woff2')
const glyphs=createRequire(import.meta.url)('lucide')
const buttons={brand:'DraftingCompass',select:'MousePointer2',pan:'Hand',line:'Waypoints',area:'Pentagon',count:'CircleDot',scale:'Ruler',more:'Layers',undo:'Undo2',redo:'Redo2',fit:'Scan',plus:'Plus',minus:'Minus',assistant:'MessageSquareText',export:'Upload',search:'Search',import:'FilePlus2'}
const chatIcons={
  history:'History',newChat:'SquarePen',connections:'SlidersHorizontal',dismiss:'X',
  send:'ArrowUp',stop:'Square',copy:'Copy',done:'Check',chevron:'ChevronRight',down:'ChevronDown',
  project:'Folder',attach:'Paperclip',summary:'ListTree',rates:'ReceiptText',scope:'ListChecks',
  model:'Box',drawing:'FileImage',chat:'MessagesSquare'
}
const sprites=[]
for(const [name,key] of Object.entries({...buttons,...chatIcons})){
  const paths=glyphs[key].map(([tag,attrs])=>`<${tag} ${Object.entries(attrs).map(([k,v])=>`${k}="${v}"`).join(' ')}/>`).join('')
  const colors=buttons[name]?{normal:'#39343d',accent:'#6628da',light:'#f6f6f5'}:{}
  if(chatIcons[name]||name==='scale')Object.assign(colors,{muted:'#69666f',dim:'#ababab'})
  if(name==='send'||name==='stop')colors.light='#f6f6f5'
  if(name==='done'||name==='dismiss')colors.accent='#6628da'
  for(const [variant,ink] of Object.entries(colors)){
    const svg=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="60" height="60" fill="none" stroke="${ink}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`
    sprites.push({name:`${name}-${variant}`,png:[...new Resvg(svg).render().asPng()]})
  }
}
writeFileSync(out+'tools.json',JSON.stringify(sprites))
const notices=['lucide','@fontsource/manrope','pdfjs-dist','utif','pako','@napi-rs/canvas','@resvg/resvg-js'].map(name=>`${name}\n${readFileSync(`node_modules/${name}/LICENSE`,'utf8')}`)
writeFileSync(out+'notices.txt',notices.join('\n\n'))
if(!process.argv.includes('--assets')&&!process.argv.includes('--engine')){
  build('studio.main',process.platform==='win32'?'Plumb.exe':'Plumb')
}
