// 坐标相对于分类滚动容器的内容起点。超宽标签已经覆盖视口时不移动。
export function railPosition({top,y,left},{width,origin,maxY},{start,end}) {
    // 已吸顶时向上取整，避免短列表的最大滚动量舍入后还差不足一个像素。
    const reserve=top>0 ? Math.max(0,origin-top) : Math.ceil(Math.max(0,origin))
    const target=top>0 ? reserve : Math.max(reserve,y)
    const right=left+width
    if(start<left && end<right)left=Math.max(start,end-width)
    else if(end>right && start>left)left=Math.min(start,end-width)
    return {left,y:Math.min(target,Math.max(maxY,reserve)),reserve}
}
