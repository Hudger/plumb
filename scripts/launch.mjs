import {mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
const args=process.argv.slice(2)
if(args.includes('--qa'))mkdirSync('target/qa',{recursive:true})
const bin=resolve('target',process.platform==='win32'?'Plumb.exe':'Plumb')
const app=Bun.spawn([bin,...args],{stdin:'inherit',stdout:'inherit',stderr:'inherit',env:{...process.env,PLUMB_BUN:process.execPath}})
process.exit(await app.exited)
