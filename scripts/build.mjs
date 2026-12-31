import {mkdirSync,readFileSync,writeFileSync,copyFileSync} from 'node:fs'
import {Resvg} from '@resvg/resvg-js'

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
const notices=['lucide','@fontsource-variable/manrope','pdfjs-dist','utif','pako','@napi-rs/canvas','@resvg/resvg-js'].map(name=>`${name}\n${readFileSync(`node_modules/${name}/LICENSE`,'utf8')}`)
writeFileSync(out+'notices.txt',notices.join('\n\n'))
if(!process.argv.includes('--assets')&&!process.argv.includes('--engine')){
  build('studio.main',process.platform==='win32'?'Plumb.exe':'Plumb')
}
