// Manual known coordinates, independent of the fixture drawing constants.
// Alder: L-shaped patio minus its rectangular island; one stepped edging run.
export const ALDER = {
  patio: [[330, 235], [930, 235], [930, 475], [670, 475], [670, 635], [330, 635]],
  island: [[560, 325], [760, 325], [760, 425], [560, 425]],
  edging: [[230, 705], [680, 705], [680, 745], [1070, 745]],
  trees: [[990, 170], [1090, 300], [1110, 500], [1080, 690], [250, 650]],
}
// Birch: rectangular terrace with a planting court cut into the south edge.
export const BIRCH = {
  patio: [[300, 240], [980, 240], [980, 640], [720, 640], [720, 520], [480, 520], [480, 640], [300, 640]],
  edging: [[230, 705], [540, 705], [540, 735], [830, 735], [830, 765], [1090, 765]],
  trees: [[600, 580], [1065, 205], [1065, 385], [1065, 565], [225, 575]],
}

// These control points belong only to the independent scoring and offline UI
// tests. Never send them to the provider. Compare unordered corners so a traced
// ring may start at any vertex and run in either direction.
export function maxOffset(project) {
  let worst=0
  const compare=(points,reference)=>{
    if (points.length!==reference.length) return Infinity
    const remaining=points.slice()
    let max=0
    for (const [x,y] of reference) {
      const distances=remaining.map(p=>Math.hypot(p.x-x,p.y-y))
      const nearest=Math.min(...distances)
      remaining.splice(distances.indexOf(nearest),1)
      max=Math.max(max,nearest)
    }
    return max
  }
  for(const [index,reference] of [ALDER,BIRCH].entries()){
    const marks=project.marks.filter(m=>m.sheet===index+1)
    const byKind=kind=>marks.filter(m=>m.kind===kind)
    if(byKind('area').length!==1 || byKind('line').length!==1) return Infinity
    const area=byKind('area')[0]
    if(area.holes.length!==(reference.island ? 1 : 0))return Infinity
    const delta=Math.max(
      compare(area.points,reference.patio),
      compare(area.holes[0] || [],reference.island || []),
      compare(byKind('line')[0].points,reference.edging),
      compare(byKind('count').flatMap(m=>m.points),reference.trees)
    )
    worst=Math.max(worst,delta*project.sheets[index].scale)
  }
  return worst
}
