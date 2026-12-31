// Keep whole condition lines together. Only long notes need splitting within a line.
export function scopeSections({notes,conditions}){
  const encoder=new TextEncoder()
  const sections=[]
  let section=''
  function flush(){
    if(section.trim())sections.push(section)
    section=''
  }
  function add(value){
    const line=value.replace(/[\u0000-\u001f\u007f]+/g,' ').trim()
    if(!line)return
    const joined=section?section+' · '+line:line
    if(encoder.encode(joined).length<=2000){section=joined;return}
    flush()
    const bytes=encoder.encode(line)
    let start=0
    while(bytes.length-start>2000){
      let end=start+2000
      while((bytes[end]&192)===128)end--
      section=new TextDecoder().decode(bytes.subarray(start,end))
      flush()
      start=end
    }
    section=new TextDecoder().decode(bytes.subarray(start))
  }
  for(const note of notes.split(/\r?\n/))add(note)
  for(const c of conditions)add(c.name+' ('+c.kind+')')
  flush()
  return sections
}
