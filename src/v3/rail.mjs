// 坐标相对于分类滚动容器的内容起点。超宽标签已经覆盖视口时不移动。
export function railPosition({top,y,left},{width,origin,maxY},{start,end}) {
    const reserve=Math.max(0,origin-Math.max(0,top))
    const target=top>0 ? reserve : Math.max(origin,y)
    const right=left+width
    if(start<left && end<right)left=Math.max(start,end-width)
    else if(end>right && start>left)left=Math.min(start,end-width)
    return {left,y:Math.min(target,Math.max(maxY,reserve)),reserve}
}
