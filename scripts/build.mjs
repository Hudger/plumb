import { mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { Resvg } from '@resvg/resvg-js'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const icons = require('lucide')
const out = 'target/'
const read = path => readFileSync(path, 'utf8')
mkdirSync(out, {recursive:true})
if (!process.argv.includes('--assets')) {
  execFileSync('blood', ['build','desk.render','--target','wasm32-unknown-unknown','--emit','cdylib',...(process.argv.includes('--release') ? ['--opt','z','--lto','full'] : ['--dev']),'-o',out+'plumb.wasm'],{stdio:'inherit'})
}
for (const name of ['ground','revision','detail']) {
  const svg = read(`assets/sample-${name}.svg`)
  const image = new Resvg(svg,{fitTo:{mode:'width',value:3000}, font:{defaultFontFamily:'Arial'}})
  writeFileSync(out+`sample-${name}.png`,image.render().asPng())
}
copyFileSync('node_modules/pdfjs-dist/build/pdf.worker.min.mjs',out+'pdf.worker.min.mjs')
copyFileSync('node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2',out+'manrope.woff2')
copyFileSync('platform/index.html',out+'index.html')
const profile=JSON.parse(read('loom_draft/profile.json'))
const palette = p => Object.entries(p).map(([key,color])=>`--${key}:#${color.toString(16).padStart(6,'0')};`).join('')
const theme=`:root{${palette(profile.light)}--radius:${profile.radius}px;--control:${profile.target}px;--panel:${profile.panelRadius}px;--rail:${profile.railWidth+72}px}html.dark{${palette(profile.dark)}color-scheme:dark}`
writeFileSync(out+'app.css',[theme,...['base','forms','reports','overlay','print'].map(name=>read(`platform/${name}.css`))].join('\n'))
const used = `drafting-compass chevron-down history ellipsis upload mouse-pointer-2 hand waypoints pentagon circle-dot door-open ruler pencil-line layers search undo-2 redo-2 scan lock-keyhole lock-keyhole-open eye eye-off file file-check-2 file-plus-2 plus arrow-up-right sliders-horizontal copy square-dashed scissors external-link trash-2 x circle-check triangle-alert chevron-left chevron-right minus folder-open settings download file-text printer sun moon keyboard archive archive-restore file-down book-open check check-check circle-help link arrow-up-right square circle cloud highlighter type pencil move-right sticky-note map-pin box zoom-in diff replace refresh-cw maximize-2 crosshair circle-plus scaling rotate-cw git-branch arrow-right arrow-down-to-line rotate-ccw save focus square-dashed-mouse-pointer expand clipboard-list file-search-2 calendar clock-3`.split(' ')
const svg={}
for(const name of used){
  const key=name.split('-').map(x=>x[0].toUpperCase()+x.slice(1)).join('')
  if(!icons[key])throw Error('Missing icon: '+name)
  svg[name]=icons[key].map(([tag,attrs])=>`<${tag} ${Object.entries(attrs).map(([k,v])=>`${k}="${v}"`).join(' ')}/>`).join('')
}
await build({entryPoints:['platform/app.mjs'],bundle:true,format:'esm',platform:'browser',target:'chrome140',outfile:out+'app.mjs',define:{PLUMB_ICONS:JSON.stringify(svg)},legalComments:'inline'})
const notices=['lucide','@fontsource-variable/manrope','pdfjs-dist','utif','pako','electron'].map(name=>`${name}\n${read(`node_modules/${name}/LICENSE`)}`)
writeFileSync(out+'notices.txt',notices.join('\n\n'))
console.log('Built desktop assets and embedded Loom profile.')
