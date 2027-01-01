import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Resvg } from '@resvg/resvg-js'
import { estimatePdf } from '../desktop/estimate.mjs'

const icons = createRequire(import.meta.url)('lucide')
const out = 'target/site/'
const read = path => readFileSync(path, 'utf8')
const copy = (from, name) => copyFileSync(from, out + name)
mkdirSync(out, { recursive: true })
const trades = ['landscaping','electrical','fencing','flooring']
const allowed = new Set(['meadow.webp', ...trades.flatMap(name=>['html','webp','plumb','pdf','xml'].map(ext=>name+'.'+ext)), 'index.html', 'site.css', '_headers', 'manrope.woff2', 'manrope-license.txt', 'lucide-license.txt',
  '404.html','agents.html','takeoff.html','estimating.html','get-started.html','robots.txt','sitemap.xml','juniper.webp','social.jpg','arrow-right.svg',
  'takeoff.png', 'summary.png', 'overlay.png', 'estimate.png', 'conversation.png', 'proposal.png', 'rooms.png', 'rollup.png', 'areas.png', 'linked.png', 'drafting-compass.svg', 'arrow-down.svg', 'arrow-up-right.svg', 'expand.svg'])
for (const file of readdirSync(out, { withFileTypes: true })) {
  if (!file.isFile() || !allowed.has(file.name)) throw Error('Unexpected file in site output: ' + file.name)
}
copy('site/_headers', '_headers')
copy('site/juniper.webp','juniper.webp')
for(const name of ['meadow',...trades]) copy(`site/${name}.webp`,`${name}.webp`)
copy('site/social.jpg','social.jpg')
execFileSync('blood', ['build', 'site.main', '-o', 'target/site-build'], { stdio: 'inherit' })
execFileSync('target/site-build', { stdio: 'inherit' })

// Keep only drafting lines on the paper. The native editor redraws the
// colored marks from the same coordinates when a project opens.
for (const name of trades) {
  const project = JSON.parse(read(`target/${name}-project.json`))
  const print = JSON.parse(read(`target/${name}-estimate.json`))
  if (project.sheets.length !== 1 || project.sheets[0].asset !== `${name}-detail` || print.issues.length) throw Error(`Invalid example: ${name}`)
  const svg = read(`target/${name}-drawing.svg`).replace(/(<svg [^>]+>)/, `$1
    <style>
    path,circle{fill:none;stroke:#696770;stroke-width:1.2}
    .vertex{display:none}.prior{stroke-dasharray:4 4}
    .dim{stroke:#918c99;stroke-width:0.8}
    text{fill:#342f37;font-size:15px;font-family:sans-serif;text-anchor:middle}
    .scale{fill:#342f37}.scale-label{text-anchor:start}
    </style>`)
  const spec = new Resvg(svg,{fitTo:{mode:'width',value:1800},background:'white'})
  if (spec.imagesToResolve().length) throw Error(`Unexpected external image: ${name}`)
  const src = 'data:image/png;base64,'+spec.render().asPng().toString('base64')
  const assets = {[project.sheets[0].asset]:{src}}
  writeFileSync(`${out}${name}.plumb`,JSON.stringify({format:'plumb/1',project,assets}))
  writeFileSync(`${out}${name}.pdf`,estimatePdf(print))
}

for (const name of ['takeoff', 'summary', 'overlay', 'estimate', 'conversation', 'proposal', 'rooms', 'rollup', 'areas', 'linked']) {
  copy(`docs/readme/${name}.png`, `${name}.png`)
}
copy('node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2', 'manrope.woff2')
copy('node_modules/@fontsource-variable/manrope/LICENSE', 'manrope-license.txt')
copy('node_modules/lucide/LICENSE', 'lucide-license.txt')

const profile = JSON.parse(read('loom_draft/profile.json'))
const palette = Object.entries(profile.light).map(([name, value]) =>
  `--${name}: #${value.toString(16).padStart(6, '0')};`).join('\n')
let css = `:root {${palette} --radius: ${profile.radius}px;}\n`
for (const name of ['drafting-compass', 'arrow-down', 'arrow-up-right', 'expand','arrow-right']) {
  const key = name.split('-').map(word => word[0].toUpperCase() + word.slice(1)).join('')
  const paths = icons[key].map(([tag, attrs]) =>
    `<${tag} ${Object.entries(attrs).map(([k,v]) => `${k}="${v}"`).join(' ')}/>`).join('')
  writeFileSync(`${out}${name}.svg`, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#${profile.light.accent.toString(16)}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`)
  css += `[data-icon="${name}"] { mask: url(${name}.svg) center / contain no-repeat; }\n`
}
writeFileSync(out + 'site.css', css + read('site/site.css'))
