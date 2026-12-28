export const walls={
    sky:{label:'晨山',ratio:1586/992,background:'linear-gradient(180deg,#101b2c00 39%,rgb(16 27 44 / 41%) 53%),var(--sky-tint,linear-gradient(180deg,#ffffff30,#ffffff00)),url(/v3/sky.webp) center/cover #8491a3'},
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
