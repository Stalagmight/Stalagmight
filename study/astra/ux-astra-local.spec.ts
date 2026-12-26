import {test} from './fixtures/coverage'
import {setupMockedPage, createProject, seedProjectWithLines} from './helpers/app'
import fs from 'node:fs'
const root='./'
test.use({viewport:{width:1440,height:900},video:'on',permissions:['clipboard-read','clipboard-write']})
for(const s of ['A','B']) test(s,async({page:p})=>{
test.setTimeout(1200000)
await p.addInitScript(()=>{(window as any).__E2E_MOCK_UNDO_EDITS__=true})
await setupMockedPage(p)
await createProject(p,'Astra '+s)
if(s==='B'){
await seedProjectWithLines(p,Array.from({length:50},(_,i)=>({name:'Tunnel '+(i+1),shots:Array.from({length:20},(_,j)=>({azimuth_in:i*6,azimuth_out:i*6,length:i===0&&j===1?0:10,depth_in:j,depth_out:j+1,comment:i===48&&j===13?'verify beacon':undefined}))})))
await p.evaluate(async()=>{let get=(window as any).__E2E_TEST__.projectStore.getState;for(let i=0;i<10;i++)await get().createCaveSection('Zone '+i,'#22aa66',get().project.lines.slice(i*5,i*5+5).map(l=>l.id))})
}
p.setDefaultTimeout(1800)
const id=(n)=>p.getByTestId(n),pause=(n=240)=>p.waitForTimeout(n), snap=async(n)=>{await pause();await p.screenshot({path:root+s+n+'.png'})}
const state=()=>p.evaluate(()=>{let a=(window as any).__E2E_TEST__,q=a.projectStore.getState().project;return [q.lines.length,q.cave_sections?.length??0,q.lines.flatMap(l=>l.shots).length,a.dataWorkspaceStore.getState().activeRowKey,...q.lines.filter((l,i)=>i<2||i>=48).map(l=>[l.id,l.name,l.cave_section_id,l.shots.map(t=>t.length)])]})
const out=(v)=>fs.appendFileSync(root+'obs',JSON.stringify(v)+'\n')
out(await state());await id('mode-data').click();await snap(process.env.EXTRA?'extra':'start')
let index=0
while(true){
const line=fs.readFileSync(root+s+(process.env.EXTRA?'extra':'')+'.txt','utf8').trim().split('\n')[index]
if(!line){await pause(150);continue}
index++;out(line)
if(line==='done')break
try{for(let a of line.split('|')){
let x=a.slice(1),[n,v]=x.split('=')
if(a.startsWith('(')){await p.mouse.click(+n,+v,{button:'right'});continue}
if(a.startsWith(')')){await p.mouse.click(+n,+v);continue}
if(a==='?')out(await p.locator('[data-testid]:visible').evaluateAll(es=>es.map(e=>e.getAttribute('data-testid')).filter(t=>!/^data-(cell|row|grid-|kind-)/.test(t)).slice(-55)))
else if(a==='!')out((await p.locator('body').innerText()).slice(-660))
else if(a==='*')out(await state())
else if(a.startsWith('@'))await snap(x)
else if(a.startsWith('#'))await p.keyboard.press(x)
else if(a.startsWith('/'))await id(n).fill(v)
else if(a.startsWith('~'))await pause(+x)
else if(a.startsWith('%'))await p.getByText(x,{exact:true}).last().click()
else if(a.startsWith(':'))await id(x).dblclick()
else if(a.startsWith('>'))await id(x).hover()
else if(a.startsWith('<'))await id(x).click({button:'right'})
else if(a.startsWith('$')){await p.evaluate(t=>navigator.clipboard.writeText(t),x.replaceAll('\\t','\t').replaceAll('\\n','\n'));await p.keyboard.press('Control+v')}
else if(a.startsWith('^'))await p.keyboard.type(x)
else if(a.startsWith('&'))await p.setViewportSize({width:+x,height:x==='1024'?768:900})
else await id(a).click()
}}catch(e){out(String(e).slice(0,320))}
}
})
