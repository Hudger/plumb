export function scanSheet(run,image,sheet,[a,b]){
  if(!image.naturalWidth)throw Error('Wait for the sheet image to load.')
  const k=Math.min(1,1800/Math.max(image.naturalWidth,image.naturalHeight))
  const width=Math.round(image.naturalWidth*k), height=Math.round(image.naturalHeight*k)
  const sx=width/sheet.width, sy=height/sheet.height
  const canvas=new OffscreenCanvas(width,height)
  const ctx=canvas.getContext('2d',{alpha:false})
  ctx.fillStyle='white'
  ctx.fillRect(0,0,width,height)
  ctx.drawImage(image,0,0,width,height)
  const {data}=ctx.getImageData(0,0,width,height)
  const rows=[]
  for(let y=0;y<height;y++){
    let row=''
    for(let x=0,i=y*width*4;x<width;x++,i+=4){
      row+=data[i]+2*data[i+1]+data[i+2]<4*180?'1':'0'
    }
    rows.push(row)
  }
  const points=[
    {x:Math.floor(sx*Math.min(a.x,b.x)),y:Math.floor(sy*Math.min(a.y,b.y))},
    {x:Math.ceil(sx*Math.max(a.x,b.x)),y:Math.ceil(sy*Math.max(a.y,b.y))}
  ]
  const {matches}=run({action:{op:'find-symbols',points},rows})
  return matches.map(({x,y})=>({x:x/sx,y:y/sy}))
}

export function reviewSymbols(matches,sheet,condition,project,bid){
  const drawing=document.querySelector('#drawing')
  const radius=Math.max(sheet.width,sheet.height)/145
  const placed=project.marks.filter(m=>m.sheet===sheet.id&&m.condition===condition.id&&m.bid===bid)
  const bar=document.createElement('div')
  bar.className='inspect'
  bar.innerHTML='<strong></strong><span aria-live="polite"></span><button data-action="apply-symbols" class="primary">Add counts</button><button data-action="clear">Cancel</button>'
  bar.querySelector('strong').textContent=condition.name
  document.querySelector('#stage').append(bar)
  const candidates=[]
  function update(){
    const n=candidates.filter(c=>c.selected).length
    bar.querySelector('span').textContent=`${n} of ${matches.length} selected`
    bar.querySelector('button').disabled=!n||n>500
  }
  for(const point of matches){
    const candidate={point,selected:!placed.some(m=>Math.hypot(m.points[0].x-point.x,m.points[0].y-point.y)<radius)}
    candidates.push(candidate)
    const dot=document.createElementNS('http://www.w3.org/2000/svg','circle')
    for(const [k,v] of Object.entries({cx:point.x,cy:point.y,r:radius,tabindex:0,role:'checkbox','aria-label':`Match ${candidates.length}`,'stroke-width':radius/4})){
      dot.setAttribute(k,String(v))
    }
    function refresh(){
      dot.setAttribute('aria-checked',String(candidate.selected))
      dot.setAttribute('fill',candidate.selected?condition.color+'88':'#ffffff99')
      dot.setAttribute('stroke',candidate.selected?condition.color:'#5c5c60')
    }
    function toggle(){candidate.selected=!candidate.selected;refresh();update()}
    dot.style.cursor='pointer'
    dot.addEventListener('click',toggle)
    dot.addEventListener('keydown',event=>{
      if(['Enter',' '].includes(event.key)){event.preventDefault();event.stopPropagation();toggle()}
    })
    refresh()
    drawing.append(dot)
  }
  update()
  return candidates
}
