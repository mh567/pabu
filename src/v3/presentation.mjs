const shade='linear-gradient(180deg,#060e256b,#080d2640 25%,#050c1f90 53%,#040b18b0)'
export const walls={
    sky:{label:'晨山',ratio:1586/992,background:'linear-gradient(180deg,#101b2c00 39%,rgb(16 27 44 / 41%) 53%),linear-gradient(180deg,#ffffff30,#ffffff00),url(/v3/sky.webp) center/cover #8491a3'},
    night:{label:'山夜',ratio:2400/1601,background:shade+',url(/v3/night.jpg) center/cover #101c32'},
    lake:{label:'湖光',ratio:2000/1333,background:shade+',url(/v3/lake.jpg) center/cover #233e58'},
    milk:{label:'乳白',light:true,background:'radial-gradient(ellipse at 14% 4%,white,transparent 60%),radial-gradient(ellipse at 92% 95%,#c4d9ea,transparent 68%),#eff4f6'},
    paper:{label:'暖纸',light:true,background:'#f4efe5'},
    ink:{label:'墨蓝',background:'#172940'}
}
export function resolveWall(value,night){
    return typeof value==='string'&&Object.hasOwn(walls,value)?value:night===false?'lake':night===true?'night':'sky'
}

export function groupSites(sites){
    const groups=new Map()
    for(const site of sites){
        const id=site.category
        if(!groups.has(id))groups.set(id,[])
        groups.get(id).push(site)
    }
    return groups
}
