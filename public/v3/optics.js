/*! Liquid Glass UI · see LICENSE.txt */
function He(v,a,{omega:P,zeta:H},ne){let F=v.x-a;if(H>.9995){let Z=v.v+P*F,xe=Math.exp(-P*ne);v.x=a+(F+Z*ne)*xe,v.v=(v.v-P*Z*ne)*xe}else{let Z=P*Math.sqrt(1-H*H),xe=(v.v+H*P*F)/Z,K=Math.exp(-H*P*ne),Ce=Math.cos(Z*ne),ve=Math.sin(Z*ne),Ye=(F*Ce+xe*ve)*K;v.x=a+Ye,v.v=K*Z*(xe*Ce-F*ve)-H*P*Ye}let Ee=Math.max(1,Math.abs(a)),ge=Math.abs(v.x-a)<5e-4*Ee&&Math.abs(v.v)<.005*Ee;return ge&&(v.x=a,v.v=0),!ge}var Ve={amount:3.55,stack:3,select:.45,selectReach:1.6,selectSpread:1.2,selectLeave:.5,reach:1.65,spread:3,hold:.2,riseSpeed:60,fadeSpeed:5.5,spreadSpeed:5,cover:.9,coverUntil:.1,coverFadeSpeed:10,halo:.35},y={line:1,band:.7,depth:.58,fall:1,soft:1,gain:1.8,dim:.65,under:.08,underFull:.24,reach:.55,reachMin:24,reachMax:96,near:.25,mid:.35,far:.4,bounce:.6,tint:1,fade:600},Ct={...Ve,reach:.7,spread:.7,riseSpeed:24,coverUntil:.5},Jo={hold:.05,riseSpeed:90,fadeSpeed:11,spreadSpeed:10},po={...Ve,stack:3.5,hold:.5},na={...Ct,stack:po.stack,hold:po.hold},W={on:!0,strength:.3,strengthDark:.16,press:1,size:.9,sizeMin:36,sizeMax:180,rise:.24,riseBounce:.2,fade:.42};var B={on:!0,smallUntil:72,smallReach:4,smallReachPerPx:.15,reach:3,reachPerPx:.04,reachMax:10,resistance:.55,follow:.18,followPerPx:5e-4,release:.5,releaseBounce:.42,stretch:.5,stretchPerSpeed:7e-5,stretchPerDrift:5e-5,smallStretchMax:.2,stretchMax:.12,driftIn:12,driftOut:10},de={on:!0,reach:1.2,reachMin:2,reachMax:6,light:.07,lightFade:1};function Zo(v){return de.on?Math.min(Math.max(de.reach*v,de.reachMin),Math.max(de.reachMin,de.reachMax)):0}var Ft=new WeakSet;function go(v,a,P=.55){return a>0?Math.sign(v)*a*(1-1/(Math.abs(v)*P/a+1)):0}var xo=(v,a,P)=>v+(a-v)*P,M=(v,a=0,P=1)=>Math.max(a,Math.min(P,v)),dt=(v,a,P)=>{let H=M((P-v)/(a-v));return H*H*(3-2*H)};var Qo=120,wo=["uDrops[0]","uDrops[1]","uDrops[2]","uDrops[3]"],ea=`#version 300 es
in vec2 a;
void main() { gl_Position = vec4(a, 0.0, 1.0); }
`,ta=`#version 300 es
precision highp float;
uniform sampler2D uWas, uNext;
uniform vec4 uMix;
out vec4 o;
void main() {
  vec2 st = gl_FragCoord.xy / vec2(textureSize(uNext, 0)) + uMix.xy;
  o = mix(textureLod(uWas, st, 0.0), texelFetch(uNext, ivec2(gl_FragCoord.xy), 0), uMix.z);
}
`,oa=`#version 300 es
precision highp float;
uniform vec2 uSize, uCenter, uHalf, uLightDir, uRoom;
uniform float uUnit, uDevicePx, uRadius, uBevel, uBodyX, uBand, uFieldRadius;
// The body's four corners, where they differ (GlassLens.corners): top left, top right, bottom
// right, bottom left. uCorners is their radius, uFieldCorners the radius the bend follows at each
// (as uRadius and uFieldRadius, which all four equal on every other glass).
uniform vec4 uCorners, uFieldCorners;
uniform vec3 uDrop;
// More droplets (GlassLens.droplets), four at most: centre, radius, bridge softness.
uniform vec4 uDrops[4];
uniform float uDropCount;
uniform vec4 uBlob;
uniform vec2 uBlobShape, uBlobNeck, uBlobFade;
uniform float uRim, uCaustic, uInner, uTopRefl, uTopBase, uRimWidth, uFresnel;
uniform float uShadow, uShadowSoft, uShadowOffset, uShadowFlush;
uniform float uLightMix, uEdgeClear;
uniform vec3 uSurface, uColor, uBorder;
uniform float uBorderWidth, uBorderAlpha;
// An outline (GlassLens.outline): its colour and opacity, and its width.
uniform vec4 uOutline;
uniform float uOutlineWidth;
uniform sampler2D uBack, uFront;
uniform float uTextured, uRefract, uMag, uDisp, uBlurCenter, uBlurEdge, uBlurShift, uFrost, uFrostBlur, uFrostMix;
uniform float uFrostEdge, uSaturation, uBendCurve, uEdgeBand;
uniform vec2 uRadial;
uniform vec4 uBezel;
uniform float uBezelShine;
uniform vec4 uGlow;
uniform vec2 uGlowHalo;
uniform float uGlowBlob;
uniform vec4 uLight;
uniform vec4 uBlobMat;
uniform vec4 uBlobLine;
uniform vec4 uBlobLook;
// The frost of large glass, worked out beforehand at a fraction of the size (FROST_PASS in the
// engine). uFrostPass.x: 0 = no such picture, the frost is worked out here as ever; 1 = this draw
// is that picture; 2 = this draw reads it. Then how many pixels one of its texels covers each
// way, and 1 / (that x the picture's size), to find a pixel in it.
uniform sampler2D uFrostPic;
uniform vec4 uFrostPass;
// How many halvings smaller the picture of the page was painted (BACK_SKIP in the engine): its
// mip levels are read that many lower.
uniform float uBackSkip;
uniform float uCssPx;
uniform sampler2D uAround;
uniform vec4 uAroundBox;
uniform float uAroundScale, uReach;
uniform vec4 uMirror, uSeen;
uniform vec2 uBounce;
uniform float uFall, uSoft;
uniform vec2 uUnder;
// The glass this one melts into (COHESION), up to four, in this glass's design units. uNear: centre
// (from the lens centre) and half size. uNearShape: corner radius, the radius its bend follows (as
// uFieldRadius), the bridge's softness, bevel. What the two share across the bridge: uNearTint
// (tint colour and how much of it covers clear glass, or the colour of tinted glass), uNearLine
// (rim line colour and opacity), uNearLook (bend, 1 = clear, rim line width, cursor light angle),
// uNearShade (shadow, its softness and offset, its design unit in this glass's), uNearMirror (as
// uMirror.z, uReach and uSoft, and how much it mirrors, × this glass's) and the light of a press,
// uNearGlow and uNearLight (as uGlow and uLight).
// uNearPair: 1 = that glass's canvas lies over this one's; how joined the two are (0 = apart, 1 =
// the bridge between them has some body: the light of a press on either fills both).
uniform float uNearCount;
uniform vec4 uNear[4], uNearShape[4], uNearTint[4], uNearLine[4], uNearLook[4], uNearShade[4], uNearMirror[4], uNearGlow[4], uNearLight[4];
uniform vec2 uNearPair[4];
// How far the light of a press runs into the glass it reaches before it has faded (× its half height).
uniform float uNearFade;
out vec4 outColor;

// design units -> texture uv (textures are uploaded flipped: top row at v = 1)
vec2 toUv(vec2 d) {
  vec2 q = d * uUnit;
  return clamp(vec2(q.x / uSize.x, 1.0 - q.y / uSize.y), vec2(0.0005), vec2(0.9995));
}
vec3 backdrop(vec2 st, float lod) {
  vec4 c = textureLod(uBack, st, max(lod - uBackSkip, 0.0));
  return c.rgb + (1.0 - c.a) * uSurface;
}
// What surrounds the glass (GlassLens.reflection), at a point of the canvas in design units and
// blurred over spread. Where the picture is empty, or there is none, it is the surface colour.
vec3 around(vec2 d, float spread) {
  vec2 st = clamp((d - uAroundBox.xy) / uAroundBox.zw, vec2(0.002), vec2(0.998));
  vec4 c = textureLod(uAround, vec2(st.x, 1.0 - st.y), log2(max(spread * uAroundScale, 1.0)));
  return c.rgb + (1.0 - c.a) * uSurface;
}
// Frosted glass: the backdrop under a gaussian blur of deviation sigma (design units),
// gathered from 32 taps on a golden-angle spiral out to 2.5 deviations. Each tap reads a
// mip about as wide as the gap between taps, so the frost stays smooth while the backdrop moves.
vec3 frosted(vec2 p, float sigma) {
  float lod = max(log2(sigma * 0.8 * uUnit) - 0.5, 0.0);
  vec3 sum = vec3(0.0);
  float total = 0.0;
  for (int i = 0; i < 32; i++) {
    float f = float(i) + 0.5;
    float r = sqrt(f / 32.0) * 2.5 * sigma;
    float a = f * 2.39996323;
    float w = exp(-0.5 * r * r / (sigma * sigma));
    sum += backdrop(toUv(p + r * vec2(cos(a), sin(a))), lod) * w;
    total += w;
  }
  return sum / total;
}
// The sharp bend: the backdrop at p pushed by bend, its colours split slightly.
vec3 bent(vec2 p, vec2 bend, float split, float lod) {
  return vec3(
    backdrop(toUv(p + bend * (1.0 + split)), lod).r,
    backdrop(toUv(p + bend), lod).g,
    backdrop(toUv(p + bend * (1.0 - split)), lod).b);
}
float roundRect(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
// The body: a rounded box with a radius of its own in each corner. (The four distances agree
// where the quadrants meet: away from a corner, a rounded box does not depend on its radius.)
float bodyRect(vec2 p, vec4 r) {
  return roundRect(p, uHalf, p.x < 0.0 ? (p.y < 0.0 ? r.x : r.w) : (p.y < 0.0 ? r.y : r.z));
}
float melt(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (a - b) / k, 0.0, 1.0);
  return mix(a, b, h) - k * h * (1.0 - h);
}
// The glass shape: a pill body, smoothly unioned with a separating droplet.
float bodyShape(vec2 p) {
  float body = bodyRect(p - vec2(uBodyX, 0.0), uCorners);
  if (uDrop.y > 0.0) {
    float d = length(p - vec2(uDrop.x, 0.0)) - uDrop.y;
    float k = max(uDrop.z, 1e-3);
    float h = clamp(0.5 + 0.5 * (d - body) / k, 0.0, 1.0);
    body = mix(d, body, h) - k * h * (1.0 - h);
  }
  // A row of droplets: each melts into the body and the droplets before it, so they leave as a chain.
  for (int i = 0; i < 4; i++) {
    if (float(i) >= uDropCount) break;
    body = melt(length(p - uDrops[i].xy) - uDrops[i].z, body, max(uDrops[i].w, 1e-3));
  }
  return body;
}
// ...and with the optional second box (uBlobShape.y = its bridge softness, 0 = none).
float blobSoft(vec2 p) {
  float k = uBlobShape.y;
  if (uBlobNeck.y > 0.0) {
    float n = (p.x - uBlobNeck.x) / uBlobNeck.y;
    // A peaked falloff: as the softness drops, the bridge thins into a thread before it breaks.
    k *= exp(0.2 - sqrt(n * n + 0.04));
  }
  // On a small body the bridge belongs to the side that faces the second box: towards the far
  // edge the softness fades out (uBlobFade: how much, and how far in), or it raises a ridge there.
  if (uBlobFade.x > 0.0) {
    float back = smoothstep(-uHalf.y, -uHalf.y + 2.0 * uHalf.y * max(uBlobFade.y, 0.01), p.y * sign(uBlob.y));
    k *= mix(1.0, back, uBlobFade.x);
  }
  return max(k, 1e-3);
}
// The glass's own shape: the body, its droplet and its blob.
float selfShape(vec2 p) {
  float s = bodyShape(p);
  if (uBlobShape.y <= 0.0) return s;
  return melt(roundRect(p - uBlob.xy, uBlob.zw, uBlobShape.x), s, blobSoft(p));
}
// A glass this one melts into (COHESION): a rounded box.
float nearBox(int i, vec2 p) {
  return roundRect(p - uNear[i].xy, uNear[i].zw, uNearShape[i].x);
}
// The shape: its own, melted into every glass within reach.
float shape(vec2 p) {
  float s = selfShape(p);
  for (int i = 0; i < 4; i++) {
    if (float(i) >= uNearCount) break;
    s = melt(nearBox(i, p), s, max(uNearShape[i].z, 1e-3));
  }
  return s;
}
// What casts the drop shadow: the body alone once a blob has a glass of its own.
float caster(vec2 p) {
  return uBlobShape.y > 0.0 && uBlobLine.z > 0.5 ? bodyShape(p) : shape(p);
}
// The body with corners at least as round as the bend is deep (see uBand in main).
float field(vec2 p) {
  float f = bodyRect(p - vec2(uBodyX, 0.0), uFieldCorners);
  if (uBlobShape.y > 0.0) f = melt(roundRect(p - uBlob.xy, uBlob.zw, uBlobShape.x), f, blobSoft(p));
  for (int i = 0; i < 4; i++) {
    if (float(i) >= uNearCount) break;
    f = melt(roundRect(p - uNear[i].xy, uNear[i].zw, uNearShape[i].y), f, max(uNearShape[i].z, 1e-3));
  }
  return f;
}
// The reference darkens linear colour; on sRGB values the same factor is k^(1/2.2).
float dim(float k) { return pow(clamp(k, 0.0, 1.0), 1.0 / 2.2); }
vec3 dim(vec3 k) { return pow(clamp(k, 0.0, 1.0), vec3(1.0 / 2.2)); }
float height(vec2 p, float bevel) {
  float t = pow(clamp(-shape(p) / bevel, 0.0, 1.0), 1.0 / 1.4);
  return sqrt(1.0 - (1.0 - t) * (1.0 - t));
}
// Radial bend (the SVG card's): towards the centre, strongest at the rim, fading over the
// half size. uRadial is the full bend per axis (design units); uEdgeBand / 0.35 = bendDepth.
float radialRatio(float d) {
  return clamp(1.0 - abs(d) / (min(uHalf.x, uHalf.y) * uEdgeBand / 0.35), 0.0, 1.0);
}
// d = shape(q): the caller has it already.
vec2 radialBend(vec2 q, float d) {
  vec2 c = q - vec2(uBodyX, 0.0);
  float k = pow(radialRatio(d), uBendCurve) * smoothstep(1.5 * uCssPx, -0.5 * uCssPx, d);
  return -c / max(length(c), 1e-4) * k * uRadial;
}
// Frost after the bend: every tap is bent on its own, and taps outside the glass are left
// out (the SVG filter saw nothing beyond the card), so the rim keeps its colour.
vec3 frostedRadial(vec2 q, float dq, float sigma) {
  float lod = max(log2(sigma * 0.8 * uUnit) - 0.5, 0.0);
  vec3 sum = vec3(0.0);
  float total = 0.0;
  for (int i = 0; i < 32; i++) {
    float f = float(i) + 0.5;
    float r = sqrt(f / 32.0) * 2.5 * sigma;
    float a = f * 2.39996323;
    vec2 t = q + r * vec2(cos(a), sin(a));
    // One shape per tap: it masks the tap and bends it.
    float dt = shape(t);
    float w = exp(-0.5 * r * r / (sigma * sigma)) * step(dt, 0.0);
    sum += backdrop(toUv(uCenter + t + radialBend(t, dt)), lod) * w;
    total += w;
  }
  return total > 1e-4 ? sum / total : backdrop(toUv(uCenter + q + radialBend(q, dq)), lod);
}
// How much of the frost this deep in the glass is read from the picture (0 = worked out here).
// Within four of the picture's texels of the rim it is worked out in full: it changes too fast
// there for a smaller picture. The picture fades in over the inner half of that band.
float frostDeep(float d) {
  if (uFrostPass.x < 1.5) return 0.0;
  float band = 4.0 * uFrostPass.y * uDevicePx;
  return 1.0 - smoothstep(-band, -0.5 * band, d);
}
vec3 frostPicture() {
  return texture(uFrostPic, gl_FragCoord.xy * uFrostPass.zw).rgb;
}

void main() {
  // The frost's own pass draws one texel for every uFrostPass.y pixels each way, and a little
  // past the rim, so that a pixel on the rim finds its neighbours in the picture.
  bool pre = uFrostPass.x > 0.5 && uFrostPass.x < 1.5;
  vec2 fc = pre ? gl_FragCoord.xy * uFrostPass.y : gl_FragCoord.xy;
  float frostReach = pre ? 1.0 + 2.0 * uFrostPass.y * uDevicePx : 1.0;
  vec2 px = vec2(fc.x, uSize.y - fc.y);
  vec2 local = px / uUnit - uCenter;
  float dist = shape(local);

  // Melted into other glass (COHESION), both canvases draw one body: each its own side of the line
  // where the two glasses are as near (side: how much nearer the nearest neighbour is here). What
  // the look depends on is shared across the bridge: a neighbour takes r / (1 + Σ r) of it, none
  // deep in this glass, half on that line, all of it deep in its own glass. Both canvases work out
  // the same values on the line, so it does not show. Without neighbours, each is this glass's own.
  float side = -1.0;
  float share = 1.0;
  float mine = dist;
  float nearTotal = 1.0;
  float nearT[4] = float[4](0.0, 0.0, 0.0, 0.0);
  float nearD[4] = float[4](0.0, 0.0, 0.0, 0.0);
  float scale = 1.0;
  float bevel = uBevel;
  float refract = uRefract;
  float blurShift = uBlurShift;
  float shadowAmount = uShadow;
  float shadowSoft = uShadowSoft;
  float shadowOffset = uShadowOffset;
  float ny = local.y / uHalf.y;
  float nx = (local.x - uBodyX) / uHalf.x;
  float ly = local.y;
  vec2 lightDir = uLightDir;
  vec3 lineColor = uBorder;
  float lineAlpha = step(1e-4, uBorderWidth) * uBorderAlpha;
  float lineWidth = uBorderWidth;
  vec3 mirrorShape = vec3(uMirror.z, uReach, uSoft);
  float glowNear = 0.0;
  float lightNear = 0.0;
  float ownLight = 1.0;
  if (uNearCount > 0.0) {
    mine = selfShape(local);
    float nearest = 1e9;
    float sumScale = 1.0;
    float sumBevel = uBevel;
    float sumRefract = uRefract;
    vec3 sumShadow = vec3(uShadow, uShadowSoft, uShadowOffset);
    vec3 sumPlace = vec3(ny, nx, ly);
    vec2 sumDir = uLightDir;
    vec3 sumLine = uBorder * lineAlpha;
    float sumAlpha = lineAlpha;
    float sumWidth = uBorderWidth * lineAlpha;
    vec3 sumMirror = mirrorShape;
    float apartAll = 0.0;
    float glowJoined = 0.0;
    float lightJoined = 0.0;
    for (int i = 0; i < 4; i++) {
      if (float(i) >= uNearCount) break;
      float d = nearBox(i, local);
      nearD[i] = d;
      nearest = min(nearest, d);
      // How far this point has gone over to the neighbour: 0 to 1 across the bridge's softness.
      float t = clamp(0.5 + (mine - d) / max(uNearShape[i].z, 1e-3), 0.0, 1.0);
      nearT[i] = t;
      float r = t / max(1.0 - t, 1e-4);
      nearTotal += r;
      vec4 n = uNear[i];
      sumScale += r * uNearShade[i].w;
      sumBevel += r * uNearShape[i].w;
      sumRefract += r * uNearLook[i].x;
      sumShadow += r * uNearShade[i].xyz;
      sumPlace += r * vec3((local.y - n.y) / n.w, (local.x - n.x) / n.z, local.y - n.y);
      sumDir += r * vec2(cos(uNearLook[i].w), sin(uNearLook[i].w));
      float a = uNearLine[i].w;
      sumLine += r * a * uNearLine[i].rgb;
      sumAlpha += r * a;
      sumWidth += r * a * uNearLook[i].z;
      sumMirror += r * uNearMirror[i].xyz;
      // The light of a press on either glass: shared like the rest while they are apart, and all of
      // it everywhere once they are joined, so it runs on through the whole body.
      // ...fading as it goes deeper into this glass from the line between them, as a reflection would.
      float join = uNearPair[i].y * exp(-max(d - mine, 0.0) / max(uHalf.y * uNearFade, 0.5));
      float apart = r * (1.0 - join);
      apartAll += apart;
      vec2 gd = (local - uNearGlow[i].xy) / max(uNearGlow[i].z, 1.0);
      float glow = uNearGlow[i].w * exp(-dot(gd, gd));
      float light = uNearLight[i].w * max(1.0 - length(local - uNearLight[i].xy) / max(uNearLight[i].z, 1e-3), 0.0);
      glowNear += apart * glow;
      lightNear += apart * light;
      glowJoined += join * glow;
      lightJoined += join * light;
    }
    side = mine - nearest;
    share = clamp(0.5 - side / (4.0 * uDevicePx), 0.0, 1.0);
    // Lengths built into the look (in design units) follow the shared design unit.
    scale = sumScale / nearTotal;
    bevel = sumBevel / nearTotal;
    refract = sumRefract / nearTotal;
    blurShift = uBlurShift + log2(max(scale, 1e-3));
    shadowAmount = sumShadow.x / nearTotal;
    shadowSoft = sumShadow.y / nearTotal;
    shadowOffset = sumShadow.z / nearTotal;
    ny = sumPlace.x / nearTotal;
    nx = sumPlace.y / nearTotal;
    ly = sumPlace.z / nearTotal;
    if (dot(sumDir, sumDir) > 1e-6) lightDir = normalize(sumDir);
    lineAlpha = sumAlpha / nearTotal;
    if (sumAlpha > 1e-4) {
      lineColor = sumLine / sumAlpha;
      lineWidth = sumWidth / sumAlpha;
    }
    mirrorShape = sumMirror / nearTotal;
    glowNear = glowNear / nearTotal + glowJoined;
    lightNear = lightNear / nearTotal + lightJoined;
    ownLight = 1.0 - apartAll / nearTotal;
  }

  // Drop shadow: tight + ambient, kept near the glass, faded before the canvas edge.
  float vFade = smoothstep(-0.1, 0.9, ny) * 0.92 + 0.08;
  // (uShadowFlush: the shadow is whole from the edge on, with no lighter band between it and the glass.)
  float outside = mix(smoothstep(-4.0 * scale, 14.0 * scale, dist), 1.0, uShadowFlush);
  float near = 1.0 - smoothstep(-6.0 * scale, shadowSoft, caster(local - vec2(0.0, shadowOffset)));
  float far = 1.0 - smoothstep(-10.0 * scale, shadowSoft * 1.5, caster(local - vec2(0.0, shadowOffset * 1.6)));
  // (uRoom: what the canvas keeps at its sides and top for the glass alone. The shadow ends before it.)
  float border = min(min(px.x - uRoom.x, px.y - uRoom.y), min(uSize.x - px.x - uRoom.x, uSize.y - px.y));
  float sh = clamp((near + far) * shadowAmount * vFade * outside, 0.0, 0.85) * smoothstep(0.0, 14.0, border);
  // One glass over the other, the upper one's shadow falls across the line between the two, onto
  // the lower one's side, and the shared place (ny) there says "above my middle: no shadow": the
  // shadow would stop at the line. So stacked glasses each cast their own shadow whole, on both
  // sides of the line, as two that have not melted do (see share below). stacked: 0 for glasses
  // side by side, where nothing of this is done, to 1 for one right over the other.
  float stacked = 0.0;
  if (uNearCount > 0.0) {
    for (int i = 0; i < 4; i++) {
      if (float(i) >= uNearCount) break;
      vec4 n = uNear[i];
      float gapX = abs(n.x - uBodyX) - uHalf.x - n.z;
      float gapY = abs(n.y) - uHalf.y - n.w;
      stacked = max(stacked, smoothstep(0.0, 1.0, (gapY - gapX) / max(min(uHalf.y, n.w), 1e-3)));
    }
    if (stacked > 0.0) {
      bool alone = uBlobShape.y > 0.0 && uBlobLine.z > 0.5;
      vec2 nearAt = local - vec2(0.0, uShadowOffset);
      vec2 farAt = local - vec2(0.0, uShadowOffset * 1.6);
      float ownNear = 1.0 - smoothstep(-6.0, uShadowSoft, alone ? bodyShape(nearAt) : selfShape(nearAt));
      float ownFar = 1.0 - smoothstep(-10.0, uShadowSoft * 1.5, alone ? bodyShape(farAt) : selfShape(farAt));
      float ownFade = smoothstep(-0.1, 0.9, local.y / uHalf.y) * 0.92 + 0.08;
      float ownOutside = mix(smoothstep(-4.0, 14.0, mine), 1.0, uShadowFlush);
      float own = clamp((ownNear + ownFar) * uShadow * ownFade * ownOutside, 0.0, 0.85) * smoothstep(0.0, 14.0, border);
      sh = mix(sh, own, stacked);
    }
  }
  vec4 outsideCol = vec4(0.0, 0.0, 0.0, 1.0 - dim(1.0 - sh));

  // Glow (see below): its strength here. It stays inside the glass unless a halo is asked for
  // (uGlowHalo: 1 = around the body, 2 = around the blob; and how much).
  float glowAt = 0.0;
  if (uGlow.w > 0.0) {
    vec2 gd = (local - uGlow.xy) / max(uGlow.z, 1.0);
    glowAt = uGlow.w * exp(-dot(gd, gd));
    if (uGlowHalo.x > 0.5) {
      // Past that edge it brightens the page the same way: the page's own colour at its
      // brightest, laid over just thick enough to lift the surface colour to L^(1 / (1 + halo)).
      float edgeDist = uGlowHalo.x > 1.5 ? roundRect(local - uBlob.xy, uBlob.zw, uBlobShape.x) : bodyRect(local - vec2(uBodyX, 0.0), uCorners);
      float halo = glowAt * uGlowHalo.y * exp(-max(edgeDist, 0.0) / 28.0) * smoothstep(0.0, 14.0, border);
      float pageL = max(dot(uSurface, vec3(0.2126, 0.7152, 0.0722)), 1e-4);
      float pageMax = max(max(uSurface.r, uSurface.g), uSurface.b);
      float cover = clamp((pow(pageL, 1.0 / (1.0 + halo)) / pageL - 1.0) * pageMax / max(1.0 - pageMax, 1e-3), 0.0, 1.0);
      outsideCol = vec4(uSurface / max(pageMax, 1e-3) * cover, cover + outsideCol.a * (1.0 - cover));
    }
  }

  // Outside the glass the shadow (and the halo) is the whole pixel: about half of every canvas
  // stops here, before the bevel, the bend and the light are worked out.
  float aa = max(fwidth(dist), 1e-4);
  float mask = 1.0 - smoothstep(-aa, aa, dist);
  // Past the line, the neighbour's own canvas draws the body: here only this glass's share of the
  // shadow the two cast together. Along the line the two canvases cross-fade over a few px: the
  // one beneath draws its glass a little past the line, and the one above fades in over it, so
  // what little the two pictures differ by (each blurs its own picture of the page) does not show
  // as a line. cover: how much of the glass this canvas draws here.
  float cover = 1.0;
  if (uNearCount > 0.0) {
    // (Stacked, each casts its own shadow on both sides: see stacked above.)
    outsideCol *= stacked > 0.0 ? mix(share, 1.0, stacked) : share;
    float fade = 4.0 * uCssPx;
    for (int i = 0; i < 4; i++) {
      if (float(i) >= uNearCount) break;
      float s = mine - nearD[i];
      if (uNearPair[i].x > 0.5) cover *= step(s, fade + 2.0 * uDevicePx);
      else cover *= smoothstep(fade, -fade, s);
    }
    if (cover <= 0.0 && !pre) {
      outColor = outsideCol * (1.0 - mask);
      return;
    }
  }
  if (mask <= 0.0 && !pre) {
    outColor = outsideCol;
    return;
  }

  // The lighting belongs to the body. A melted blob takes none of it (no reflection, inner
  // shading, rim light or caustic): its face stays flat, and the light fades out where it begins.
  float lit = 1.0;
  if (uBlobShape.y > 0.0) lit = 1.0 - smoothstep(-2.0, 8.0, bodyRect(local - vec2(uBodyX, 0.0), uCorners));
  // A blob with a glass of its own: its tint, frost and bend take over where the light leaves.
  float own = (1.0 - lit) * uBlobLine.z;
  float frostCover = mix(uFrost, uBlobMat.x, own);
  float frostBlur = mix(uFrostBlur, uBlobMat.y, own);
  float bendCurve = mix(uBendCurve, uBlobMat.z, own);
  float edgeBand = mix(uEdgeBand, uBlobMat.w, own);

  // Surface normal from the bevel height field.
  float e = 1.25 * scale;
  float h = height(local, bevel);
  vec2 grad = vec2(height(local + vec2(e, 0.0), bevel) - h, height(local + vec2(0.0, e), bevel) - h) / e;
  vec3 normal = normalize(vec3(-grad * 42.0 * scale, 1.0));
  float depth = clamp(1.0 - h, 0.0, 1.0);
  float edge = 1.0 - smoothstep(0.0, bevel * edgeBand, -dist);
  vec2 dir = normalize(vec2(shape(local + vec2(e, 0.0)) - dist, shape(local + vec2(0.0, e)) - dist) + 1e-6);

  vec3 glass;
  if (uTextured > 0.5 && uBezel.x > 0.0) {
    // Bezel bend (Glisse's optics, MIT). uBezel: the bevel's width, the pull at the very edge
    // (design units), the zoom, and how far apart the colours are read along the pull.
    // The way in from the rim turns smoothly round each corner: that of a shape whose corners
    // are at least as round as the bevel is wide (the field; see uFieldRadius).
    float fd = field(local);
    vec2 way = normalize(vec2(field(local + vec2(e, 0.0)) - fd, field(local + vec2(0.0, e)) - fd) + 1e-6);
    float x = clamp(-dist / uBezel.x, 0.0, 1.0);
    float pull = uBezel.y * (1.0 - sqrt((2.0 - x) * x));
    vec2 middle = uCenter + vec2(uBodyX, 0.0);
    vec2 base = middle + (local - vec2(uBodyX, 0.0)) / uBezel.z - way * pull;
    vec2 spread = way * pull * uBezel.w;
    // (Read apart by under a fifth of a device px, the colours are one reading.)
    bool split = dot(spread, spread) * uUnit * uUnit >= 0.04;
    if (frostBlur > 0.0 && dist < frostReach) {
      // Frosted: each colour gathers its own patch, where the weight of its readings lies.
      // (Deep in large glass it is read from the frost's own picture, as on every other bend.)
      float deep = frostDeep(dist);
      vec3 frost = deep > 0.0 ? frostPicture() : vec3(0.0);
      if (deep < 1.0) {
        vec3 here = split
          ? vec3(frosted(base + spread * 0.7778, frostBlur).r, frosted(base, frostBlur).g, frosted(base - spread * 0.7778, frostBlur).b)
          : frosted(base, frostBlur);
        frost = mix(here, frost, deep);
      }
      if (pre) {
        outColor = vec4(frost, 1.0);
        return;
      }
      glass = frost;
    } else if (split) {
      // Seven readings along the bend: red weighted to the far end, blue to the near, green
      // between, each as soft as the readings are apart, so the colours run into each other.
      float wide = max(log2(max(length(spread) * uUnit / 3.0, 1.0)), 0.0);
      vec3 a = backdrop(toUv(base + spread), wide);
      vec3 b = backdrop(toUv(base + spread * 0.6667), wide);
      vec3 c = backdrop(toUv(base + spread * 0.3333), wide);
      vec3 d = backdrop(toUv(base), wide);
      vec3 f = backdrop(toUv(base - spread * 0.3333), wide);
      vec3 g = backdrop(toUv(base - spread * 0.6667), wide);
      vec3 k = backdrop(toUv(base - spread), wide);
      glass = vec3(
        (a.r + b.r * 0.6667 + c.r * 0.3333) * 0.5,
        (b.g * 0.3333 + c.g * 0.6667 + d.g + f.g * 0.6667 + g.g * 0.3333) / 3.0,
        (f.b * 0.3333 + g.b * 0.6667 + k.b) * 0.5);
    } else {
      glass = backdrop(toUv(base), 0.0);
    }
    if (uSaturation != 1.0) glass = max(mix(vec3(dot(glass, vec3(0.2126, 0.7152, 0.0722))), glass, uSaturation), 0.0);
  } else if (uTextured > 0.5 && (uRadial.x > 0.0 || uRadial.y > 0.0)) {
    // Radial bend, then frost: the old SVG card's rim.
    float ratio = radialRatio(dist);
    float sharpLod = max(uBlurShift, 0.0);
    if (uFrostBlur > 0.0 && dist < frostReach) {
      float deep = frostDeep(dist);
      vec3 frost = deep > 0.0 ? frostPicture() : vec3(0.0);
      if (deep < 1.0) frost = mix(frostedRadial(local, dist, uFrostBlur * mix(1.0, uFrostEdge, pow(ratio, 1.3))), frost, deep);
      if (pre) {
        outColor = vec4(frost, 1.0);
        return;
      }
      glass = uFrostMix < 1.0 ? mix(bent(uCenter + local, radialBend(local, dist), uDisp * 0.35, sharpLod), frost, uFrostMix) : frost;
    } else {
      glass = bent(uCenter + local, radialBend(local, dist), uDisp * 0.35, sharpLod);
    }
    if (uSaturation != 1.0) glass = max(mix(vec3(dot(glass, vec3(0.2126, 0.7152, 0.0722))), glass, uSaturation), 0.0);
  } else if (uTextured > 0.5) {
    // Refraction: magnify the middle, bend inwards at the rim, split colours slightly.
    // A lens with square corners (uBand > 0) bends deeper than its corner radius. The
    // bend then follows a shape whose corners are at least that round: on the real
    // shape its direction would break along the diagonals. Mask and light keep the real shape.
    float bendEdge = edge;
    vec2 bendDir = dir;
    if (uBand > 0.0) {
      float fd = field(local);
      bendDir = normalize(vec2(field(local + vec2(e, 0.0)) - fd, field(local + vec2(0.0, e)) - fd) + 1e-6);
      bendEdge = 1.0 - smoothstep(0.0, uBand, -fd);
    }
    vec2 magnified = local / (uMag * h + 1.0);
    vec2 bend = -bendDir * refract * pow(bendEdge, bendCurve);
    float split = uDisp * 0.35 * (1.0 - own);
    float lod = max(mix(uBlurCenter, uBlurEdge, pow(bendEdge, 1.3)) + blurShift, 0.0);
    vec2 at = uCenter + magnified;
    if (frostBlur > 0.0 && dist < frostReach) {
      // Frosted (inside the glass only: outside, nothing of it shows). The frost hides the
      // colour split, so one bent point is enough; uFrostMix lets the sharp bend show through.
      float deep = frostDeep(dist);
      vec3 frost = deep > 0.0 ? frostPicture() : vec3(0.0);
      if (deep < 1.0) frost = mix(frosted(at + bend, frostBlur * mix(1.0, uFrostEdge, pow(bendEdge, 1.3))), frost, deep);
      if (pre) {
        outColor = vec4(frost, 1.0);
        return;
      }
      glass = uFrostMix < 1.0 ? mix(bent(at, bend, split, lod), frost, uFrostMix) : frost;
    } else {
      glass = bent(at, bend, split, lod);
    }
    // Vibrancy: what shows through, more (or less) saturated; a blob's own glass has its own.
    float vivid = mix(uSaturation, uBlobLook.w, own);
    if (vivid != 1.0) glass = max(mix(vec3(dot(glass, vec3(0.2126, 0.7152, 0.0722))), glass, vivid), 0.0);
  } else {
    // Tinted glass: its own colour in the middle, thinning towards the rim.
    glass = mix(uSurface, uColor, 1.0 - edge * uEdgeClear);
  }

  // (The frost's own pass ends here: where there is no frost, its picture is empty.)
  if (pre) {
    outColor = vec4(0.0);
    return;
  }

  // Top reflection.
  float top = ((1.0 - smoothstep(-0.05, 0.75, ny)) * (1.0 - nx * 0.12) * uTopRefl * 0.6 + uTopBase) * lit;
  vec3 topDim = dim(1.0 - vec3(1.0, 1.0, 0.72) * top);
  glass *= topDim;
  vec3 seenThrough = glass;

  // Frosted resting state: a still lens is the flat highlight colour.
  glass = mix(glass, mix(uColor, uBlobLook.rgb, own), frostCover * step(0.5, uTextured));
  // Melted into a neighbour (COHESION), the glass turns into that one's tint or colour across the
  // bridge. Clear glass beside tinted turns all the way by the line, for the tinted side cannot
  // draw what lies behind: that one keeps its own look, and the clear side meets it there.
  float mirrorShare = 1.0;
  if (uNearCount > 0.0) {
    vec3 sumLook = glass;
    float sumW = 1.0;
    float sumMirrors = 1.0;
    for (int i = 0; i < 4; i++) {
      if (float(i) >= uNearCount) break;
      bool clearNear = uNearLook[i].y > 0.5;
      float t = clearNear == (uTextured > 0.5) ? nearT[i] : (clearNear ? 0.0 : min(1.0, 2.0 * nearT[i]));
      float w = t / max(1.0 - t, 1e-4);
      vec3 look = clearNear ? mix(seenThrough, uNearTint[i].rgb, uNearTint[i].a) : mix(uSurface, uNearTint[i].rgb, 1.0 - edge * uEdgeClear) * topDim;
      sumLook += w * look;
      sumW += w;
      sumMirrors += w * uNearMirror[i].w;
    }
    glass = sumLook / sumW;
    // What it mirrors is shared the same way: towards tinted glass, which mirrors nothing, it fades
    // out. Each canvas mirrors its own picture of the surroundings, so the mirror fades out across
    // the bridge too, to nothing on the line: the middle of one body mirrors nothing anyway.
    mirrorShare = sumMirrors / sumW;
    for (int i = 0; i < 4; i++) {
      if (float(i) >= uNearCount) break;
      mirrorShare *= 1.0 - 4.0 * nearT[i] * (1.0 - nearT[i]);
    }
  }

  // Inner shading: just inside the rim, a wide band on the left, a deep ring.
  float up = clamp(-dir.y, 0.0, 1.0);
  float right = clamp(dir.x, 0.0, 1.0);
  float left = clamp(-dir.x, 0.0, 1.0);
  float down = clamp(dir.y, 0.0, 1.0);
  float inner = uInner * lit;
  float innerBand = smoothstep(bevel * -0.19, bevel * -0.024, dist);
  glass *= dim(1.0 - innerBand * (up + left * 0.6 + right * 0.3 + down * 0.15) * inner * 2.2);
  float deepBand = smoothstep(bevel * -0.73, bevel * -0.13, dist);
  glass *= dim(1.0 - deepBand * left * inner * 2.0);
  float hx = (dist + bevel * 0.45) / (bevel * 0.26);
  float ring = exp(-hx * hx);
  glass *= dim(1.0 - ring * (right * 0.9 + up * 0.5 + left * 0.4 + down * 0.3) * inner * 1.5);

  // Rim light + fresnel; leans a little towards the cursor when there is one.
  float fresnel = pow(clamp(1.0 - normal.z, 0.0, 1.0), 6.0);
  float rimW = max(uDevicePx * 1.1, scale) * uRimWidth;
  float rimLine = 1.0 - smoothstep(0.0, rimW * 1.6, abs(dist + rimW * 1.8));
  float fall = exp(-(ly / (30.0 * scale)) * (ly / (30.0 * scale)));
  float studio = right * right * fall * 0.9 + down * down * 0.2 + left * left * 0.55;
  float lightCos = dot(dir, lightDir);
  float facing = clamp(lightCos, 0.0, 1.0);
  float away = clamp(-lightCos, 0.0, 1.0);
  float aimed = facing * facing * 0.9 + away * away * 0.55;
  float lean = uLightMix * 0.4;
  float rimDir = mix(studio, aimed, lean);
  float front = mix(right, facing, lean);
  float back = mix(left, away, lean);
  // What this point of the glass mirrors. The bevel is a curved mirror: its very edge looks far
  // out, the way the rim faces there, and the look shortens with depth, down to nothing at the
  // band's inner end (uMirror.z). So a neighbour's picture is squeezed into the rim, deepest
  // where it is nearest and thinner as the rim turns away from it: a crescent on a round glass,
  // on a pill a band that tapers round the ends. Each point gathers a soft patch of the
  // surroundings (uSoft wide) at three places along its look, so the picture has no hard edge.
  // What the glass lies on is gathered the same way on the rim's inner side, as far in as the
  // look goes out (no further than the glass's shorter half): the mirror shows what differs from
  // that, so a picture the glass lies on is not taken for a neighbour. It counts once it differs
  // from the page's surface by more than a neighbour's colour can reach in through those soft
  // patches (uUnder: from where, and where in full): on a plain page it is the surface itself.
  float into = clamp(-dist / mirrorShape.x, 0.0, 1.0);
  float look = mirrorShape.y * (1.0 - into);
  vec2 rimAt = uCenter + local - dir * dist;
  vec2 across = vec2(-dir.y, dir.x) * mirrorShape.z * 0.7;
  bool mirrors = uMirror.x + uMirror.y > 0.0 && into < 1.0;
  float inside = min(uHalf.x, uHalf.y);
  vec3 seen = vec3(0.0);
  vec3 under = mirrors ? vec3(0.0) : uSurface;
  for (int i = 0; i < 3; i++) {
    float ahead = look * (0.4 + 0.3 * float(i));
    vec2 at = rimAt + dir * ahead;
    seen += (around(at, mirrorShape.z) * 0.4 + around(at + across, mirrorShape.z) * 0.3 + around(at - across, mirrorShape.z) * 0.3) * uSeen[i];
    if (mirrors) {
      vec2 below = rimAt - dir * min(ahead, inside);
      under += (around(below, mirrorShape.z) * 0.4 + around(below + across, mirrorShape.z) * 0.3 + around(below - across, mirrorShape.z) * 0.3) * uSeen[i];
    }
  }
  vec3 lies = abs(under - uSurface);
  under = mix(uSurface, under, smoothstep(uUnder.x, uUnder.y, max(max(lies.r, lies.g), lies.b)));
  // The light is white where it lands; the far side and the bottom are lit by what bounces back
  // from the surroundings, and take their colour (white from anything dark or grey).
  float seenMax = max(max(seen.r, seen.g), seen.b);
  vec3 bounce = mix(vec3(1.0), seen / max(seenMax, 1e-3), smoothstep(0.08, 0.5, seenMax) * uBounce.y);
  vec3 rimCol = mix(vec3(1.0), bounce, down * 0.6);
  rimCol = mix(rimCol, bounce * uBounce.x, back * 0.85);
  glass += rimCol * (rimLine * rimDir * uRim + fresnel * front * uFresnel * step(0.001, uRim)) * lit;

  // Reflection: the rim mirrors what differs from what the glass lies on (the page's surface, or
  // the picture under it). A neighbour of another colour shows on the rim that faces it; a darker
  // one dims it a little. What lies under the glass itself shows through it and is mirrored
  // nowhere: the tint covers the glass to its edge.
  // (uMirror: on the line, in the band inside it, that band's depth, the dimming. uSeen.w: the gain.)
  // much: how far what is seen differs from what is under; hue: that difference at full strength.
  vec3 differs = (seen - under) * uSeen.w;
  float much = max(max(abs(differs.r), abs(differs.g)), abs(differs.b));
  vec3 hue = differs / max(much, 1e-4);
  much = min(much, 1.0);
  // On the rim it is the rim light's own line, no thicker; the band begins inside that line.
  float band = pow(1.0 - into, uFall) * uMirror.y * smoothstep(0.0, rimW * 1.8, -dist);
  float mirror = min(lit * max(rimLine * uMirror.x, band), 1.0) * much * mirrorShare;
  // What it lacks of the colour under the glass is taken out of the glass; then the glass is
  // lifted towards the neighbour's colour: dark glass mirrors it on any page.
  glass *= 1.0 - max(-hue, 0.0) * mirror * uMirror.w;
  glass += max(clamp(under + hue, 0.0, 1.0) - glass, 0.0) * mirror;

  // Glow: light let in at one point, fading smoothly with distance. It brightens whatever glass
  // is near, evenly from the middle to the rim, a melted blob included (the halo is above),
  // unless the light is kept to the body (uGlowBlob: how much of it the blob takes).
  // Melted, the light of a press on a neighbour runs on into this side of the bridge.
  float glassL = max(dot(glass, vec3(0.2126, 0.7152, 0.0722)), 1e-4);
  float glowHere = glowAt * mix(uGlowBlob, 1.0, lit);
  if (uNearCount > 0.0) glowHere = glowHere * ownLight + glowNear;
  glass *= pow(glassL, 1.0 / (1.0 + glowHere)) / glassL;

  // Pointer light (LIGHT): white laid over the glass, strongest where the press landed and falling
  // off evenly to nothing at its radius. (uLight: its centre, its radius, how white.)
  float white = uLight.w > 0.0 ? uLight.w * max(1.0 - length(local - uLight.xy) / max(uLight.z, 1e-3), 0.0) : 0.0;
  if (uNearCount > 0.0) white = white * ownLight + lightNear;
  if (white > 0.0) glass = mix(glass, vec3(1.0), min(white, 1.0));

  // Caustic: warm light gathering inside the bottom edge.
  glass += vec3(1.0, 0.92, 0.86) * smoothstep(0.72, 0.98, depth) * down * uCaustic * lit;

  // Bordered body (outline buttons): a flat line just inside the edge.
  glass = mix(glass, lineColor, smoothstep(-lineWidth - aa, -lineWidth + aa, dist) * lineAlpha);
  // An outline on the very edge, over that line: what is left of the line shows just inside it.
  if (uOutlineWidth > 0.0) glass = mix(glass, uOutline.rgb, smoothstep(-uOutlineWidth - aa, -uOutlineWidth + aa, dist) * uOutline.a);
  // The light on a bezel's rim (Glisse's, as iOS draws it): a line brightest at the very edge
  // and gone 1.22px in, slightly bowed. A light from the upper left lights the left side and the
  // top, its echo the right side and the bottom; it fades out over the corners between and is a
  // little wider on the two it faces.
  if (uBezelShine > 0.0) {
    float toLight = abs(dir.x + dir.y);
    float along = max(-dist, 0.0) / (1.22 * uCssPx * sqrt(max(1.0, toLight)));
    if (along < 1.0) glass = mix(glass, vec3(1.0), uBezelShine * pow(min(1.0, toLight), 1.5) * (1.0 - pow(along, 1.5)));
  }
  // ...and the line of a blob with its own glass, in its own shade.
  glass = mix(glass, vec3(uBlobLine.w), smoothstep(-uBlobLine.x - aa, -uBlobLine.x + aa, dist) * uBlobLine.y * own);
  vec4 col = mix(outsideCol, vec4(clamp(glass, 0.0, 1.0), 1.0), mask * cover);
  // Front layer (selected labels) sits on the frosted pill and fades as the lens clears.
  vec4 fg = texture(uFront, gl_FragCoord.xy / uSize) * mask * cover * uFrost * step(0.5, uTextured);
  outColor = fg + col * (1.0 - fg.a);
}
`;function aa(){let v=document.createElement("canvas"),a=v.getContext("webgl2",{alpha:!0,premultipliedAlpha:!0,antialias:!1,depth:!1,stencil:!1});if(!a)return null;let P=(e,t)=>{let r=a.createShader(e);return r?(a.shaderSource(r,t),a.compileShader(r),r):null},H=P(a.VERTEX_SHADER,ea),ne=P(a.FRAGMENT_SHADER,oa),F=a.createProgram();if(!H||!ne||!F)return null;if(a.attachShader(F,H),a.attachShader(F,ne),a.linkProgram(F),!a.getProgramParameter(F,a.LINK_STATUS)){for(let e of[H,ne])a.getShaderParameter(e,a.COMPILE_STATUS)||console.warn("[liquid-glass] shader failed to compile",a.getShaderInfoLog(e));return null}a.useProgram(F),a.bindBuffer(a.ARRAY_BUFFER,a.createBuffer()),a.bufferData(a.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),a.STATIC_DRAW);let Ee=a.getAttribLocation(F,"a");a.enableVertexAttribArray(Ee),a.vertexAttribPointer(Ee,2,a.FLOAT,!1,0,0);let ge=()=>{let e=document.createElement("canvas");return{canvas:e,ctx:e.getContext("2d")}},Z=e=>{a.texParameteri(a.TEXTURE_2D,a.TEXTURE_WRAP_S,a.CLAMP_TO_EDGE),a.texParameteri(a.TEXTURE_2D,a.TEXTURE_WRAP_T,a.CLAMP_TO_EDGE),a.texParameteri(a.TEXTURE_2D,a.TEXTURE_MAG_FILTER,a.LINEAR),a.texParameteri(a.TEXTURE_2D,a.TEXTURE_MIN_FILTER,e?a.LINEAR_MIPMAP_LINEAR:a.LINEAR)},xe=e=>{let t=a.createTexture();return a.bindTexture(a.TEXTURE_2D,t),a.texImage2D(a.TEXTURE_2D,0,a.RGBA,1,1,0,a.RGBA,a.UNSIGNED_BYTE,new Uint8Array(4)),Z(e),e&&a.generateMipmap(a.TEXTURE_2D),t},K=ge(),Ce=(e,t,r,n)=>e.tex&&e.w===t&&e.h===r?(a.bindTexture(a.TEXTURE_2D,e.tex),!1):(e.tex&&a.deleteTexture(e.tex),e.tex=a.createTexture(),a.bindTexture(a.TEXTURE_2D,e.tex),Z(n),a.texStorage2D(a.TEXTURE_2D,n?Math.floor(Math.log2(Math.max(t,r)))+1:1,a.RGBA8,t,r),e.w=t,e.h=r,!0),ve=(e,t,r,n)=>{let l=t.width,s=t.height;if(Ce(e,l,s,r)&&(n=null),n&&K.ctx){let o=Math.min(l,Math.max(K.canvas.width,n.w)),h=Math.min(s,Math.max(K.canvas.height,n.h));(K.canvas.width!==o||K.canvas.height!==h)&&(K.canvas.width=o,K.canvas.height=h),n={x:Math.min(n.x,l-o),y:Math.min(n.y,s-h),w:o,h};let c=K.ctx;c.globalCompositeOperation="copy",c.imageSmoothingEnabled=!1,c.drawImage(t,n.x,n.y,n.w,n.h,0,0,n.w,n.h),a.texSubImage2D(a.TEXTURE_2D,0,n.x,s-n.y-n.h,a.RGBA,a.UNSIGNED_BYTE,K.canvas)}else n=null,a.texSubImage2D(a.TEXTURE_2D,0,0,0,a.RGBA,a.UNSIGNED_BYTE,t);return r&&a.generateMipmap(a.TEXTURE_2D),n??null},Ye=ge(),At=ge();if(!Ye.ctx||!At.ctx)return null;let vo=12,Te=new Map,yo=0,Nt=(e,t)=>{let r=ge();return r.canvas.width=e,r.canvas.height=t,r},Mo=(e,t,r,n)=>{let l=`${e}x${t}|${r}x${n}`,s=Te.get(l);if(!s){if(Te.size>=vo){let o="",h=1/0;for(let[m,p]of Te)p.used<h&&([o,h]=[m,p.used]);let c=Te.get(o);for(let m of c?[c.back,c.front]:[])m&&(m.canvas.width=m.canvas.height=0);Te.delete(o)}Te.set(l,s={back:Nt(e,t),front:null,used:0})}return r&&!s.front&&(s.front=Nt(r,n)),s.used=++yo,s},So={most:2},Eo=(e,t)=>{let r=e.refraction;if(!r||e.blob?.material||M(r.blurMix??1)<1)return 0;let n=Math.max(0,r.blur??0)*Math.min(1,Math.max(.05,e.tune?.frostEdge??1))*t;return n>0?M(Math.floor(Math.log2(n*.8)-.5),0,So.most):0},qe=new Map,he=ge();if(!he.ctx)return null;let ct=[],se=new Map,Q=.5,$e=new Set,Pt=.25,To=2,ye=document.createElement("canvas"),Ae=ye.getContext("2d",{willReadFrequently:!0}),ko=e=>{if(!Ae)return null;let t=Math.max(1,Math.round(e.width*Pt)),r=Math.max(1,Math.round(e.height*Pt));return(ye.width<t||ye.height<r)&&(ye.width=Math.max(ye.width,t),ye.height=Math.max(ye.height,r)),Ae.globalCompositeOperation="copy",Ae.imageSmoothingQuality="high",Ae.drawImage(e,0,0,e.width,e.height,0,0,t,r),Ae.getImageData(0,0,t,r).data},Ro=(e,t)=>{if(e.length!==t.length)return!0;for(let r=0;r<e.length;r++)if(Math.abs(e[r]-t[r])>To)return!0;return!1},Ne,ft=()=>{if(Ne!==void 0)return Ne;Ne=null;let e=P(a.FRAGMENT_SHADER,ta),t=a.createProgram(),r=a.createFramebuffer();return!e||!t||!r||(a.attachShader(t,H),a.attachShader(t,e),a.bindAttribLocation(t,Ee,"a"),a.linkProgram(t),!a.getProgramParameter(t,a.LINK_STATUS))?null:(a.useProgram(t),a.uniform1i(a.getUniformLocation(t,"uWas"),4),a.uniform1i(a.getUniformLocation(t,"uNext"),5),a.useProgram(F),Ne={program:t,at:a.getUniformLocation(t,"uMix"),fbo:r,sure:!1})},je=e=>{[e.pic,e.next]=[e.next,e.pic],e.since=0},Bo=(e,t,r,n)=>{let l=ft();if(!l)return je(e);if(a.activeTexture(a.TEXTURE4),a.bindTexture(a.TEXTURE_2D,e.was.tex),a.activeTexture(a.TEXTURE5),a.bindTexture(a.TEXTURE_2D,e.next.tex),a.activeTexture(a.TEXTURE2),Ce(e.pic,e.w,e.h,!0),a.bindFramebuffer(a.FRAMEBUFFER,l.fbo),a.framebufferTexture2D(a.FRAMEBUFFER,a.COLOR_ATTACHMENT0,a.TEXTURE_2D,e.pic.tex,0),!l.sure&&(l.sure=!0,a.checkFramebufferStatus(a.FRAMEBUFFER)!==a.FRAMEBUFFER_COMPLETE))return a.bindFramebuffer(a.FRAMEBUFFER,null),Ne=null,je(e);a.viewport(0,0,e.w,e.h),a.useProgram(l.program),a.uniform4f(l.at,e.dx,e.dy,t,0),a.drawArrays(a.TRIANGLES,0,3),a.bindFramebuffer(a.FRAMEBUFFER,null),a.useProgram(F),a.viewport(0,0,r,n),a.generateMipmap(a.TEXTURE_2D)},mt=400,Lo=2e3,Ke=!1,Gt=!1,Pe={back:xe(!0),front:xe(!1)};a.activeTexture(a.TEXTURE3),a.bindTexture(a.TEXTURE_2D,Pe.front),a.activeTexture(a.TEXTURE0);let Fo=120,bt={reach:48,after:600};a.pixelStorei(a.UNPACK_FLIP_Y_WEBGL,!0),a.pixelStorei(a.UNPACK_PREMULTIPLY_ALPHA_WEBGL,!0),a.uniform1i(a.getUniformLocation(F,"uBack"),0),a.uniform1i(a.getUniformLocation(F,"uFront"),1),a.uniform1i(a.getUniformLocation(F,"uAround"),2);let Je={area:15e4,sigma:5,texel:2.5,most:3};a.uniform1i(a.getUniformLocation(F,"uFrostPic"),3);let pt=a.getUniformLocation(F,"uFrostPass"),gt=0,C={tex:null,fbo:null,w:0,h:0,broken:!1},Co=(e,t)=>{if(C.broken)return!1;if(C.tex&&C.w>=e&&C.h>=t)return!0;let r=Math.max(C.w,e),n=Math.max(C.h,t);return C.tex&&a.deleteTexture(C.tex),C.tex=a.createTexture(),a.activeTexture(a.TEXTURE3),a.bindTexture(a.TEXTURE_2D,C.tex),Z(!1),a.texStorage2D(a.TEXTURE_2D,1,a.RGBA8,r,n),C.fbo??=a.createFramebuffer(),a.bindFramebuffer(a.FRAMEBUFFER,C.fbo),a.framebufferTexture2D(a.FRAMEBUFFER,a.COLOR_ATTACHMENT0,a.TEXTURE_2D,C.tex,0),C.broken=a.checkFramebufferStatus(a.FRAMEBUFFER)!==a.FRAMEBUFFER_COMPLETE,a.bindFramebuffer(a.FRAMEBUFFER,null),C.w=r,C.h=n,!C.broken},xt=new Map,Ao=e=>(xt.has(e)||xt.set(e,a.getUniformLocation(F,e)),xt.get(e)??null),ce=[],ke=[],Ge=[],d=(e,t,r,n,l)=>{ke.push(e),Ge.push(r===void 0?1:n===void 0?2:l===void 0?3:4),ce.push(t,r??0,n??0,l??0)},Dt=new Map,No=()=>{for(let e=0;e<ke.length;e++){let t=e*4,r=ce[t],n=ce[t+1],l=ce[t+2],s=ce[t+3],o=Dt.get(ke[e]);if(o&&o[0]===r&&o[1]===n&&o[2]===l&&o[3]===s)continue;o?[o[0],o[1],o[2],o[3]]=[r,n,l,s]:Dt.set(ke[e],o=[r,n,l,s]);let h=Ao(ke[e]);Ge[e]===1?a.uniform1f(h,r):Ge[e]===2?a.uniform2f(h,r,n):Ge[e]===3?a.uniform3f(h,r,n,l):a.uniform4f(h,r,n,l,s)}},Ut=new WeakMap,ie=new Set,Ot=window.matchMedia("(prefers-reduced-motion: reduce)"),Ze=!1,wt=document.createElement("canvas");wt.width=wt.height=1;let De=wt.getContext("2d",{willReadFrequently:!0}),Po=/^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\)|black|white|transparent)$/i,Qe=new Map,Go=e=>{if(!De)return[1,1,1,1];let t=Po.test(e)&&!/currentcolor/i.test(e),r=t?Qe.get(e):void 0;if(r)return[r[0],r[1],r[2],r[3]];let n=document.createElement("span");n.style.color=e,document.body.appendChild(n);let l=getComputedStyle(n).color;n.remove(),De.clearRect(0,0,1,1),De.fillStyle=l,De.fillRect(0,0,1,1);let[s,o,h,c]=De.getImageData(0,0,1,1).data;return t&&(Qe.size>400&&Qe.clear(),Qe.set(e,[s/255,o/255,h/255,c/255])),[s/255,o/255,h/255,c/255]},k={x:0,y:0,active:!1,moved:!1,mix:0},A={x:0,y:0,over:null,id:-1},ee=new Map,vt=!1,$=e=>e.canvas.parentElement,zt=e=>!!e.blob&&Math.abs(A.x-(e.sx-e.bodyX+e.blob.x))<=e.blob.hx&&Math.abs(A.y-(e.sy+e.blob.y))<=e.blob.hy,Xt=(e,t)=>{if((Math.abs(A.x-t.sx)>t.hx||Math.abs(A.y-t.sy)>t.hy)&&!zt(t))return!1;if(t.free)return!0;let r=$(e);return!!r&&A.over instanceof Node&&r.contains(A.over)&&!r.matches(':disabled, [data-disabled], [aria-disabled="true"]')},Do=e=>{let t=$(e);for(let[r,n]of ee){let l=$(r);if(r!==e&&!n.free&&r.visible&&t&&l&&l!==t&&t.contains(l)&&Xt(r,n))return!1}return!0},Uo=(e,t,r)=>{let n=ee.get(e);if(!n)return!1;let l=n.press||n.key,s=W.on&&l?W.press:0;if(r){let o=n.glow.x!==s;return n.glow.x=s,n.glow.v=0,o}return He(n.glow,s,l?{omega:2*Math.PI/Math.max(W.rise,.01),zeta:M(1-W.riseBounce,.05,1)}:{omega:2*Math.PI/Math.max(W.fade,.01),zeta:1},t)},_t=":is([role=option],[role=menuitem],[data-glass-item],[data-glass-pick])",fe=new Map,et=(e,t=!1)=>{if(t)return{...et(e),...Jo};if(e<=0)return Ve;if(e>=1)return Ct;let r={...Ve};for(let n of Object.keys(r))r[n]=xo(Ve[n],Ct[n],e);return r},Ue=(e,t,r,n,l,s=!1,o=!1)=>{let h=$(e);if(!h)return null;let c=fe.get(e);c||fe.set(e,c={glow:{x:0,v:0},spread:{x:0,v:0},x:0,y:0,hold:0,level:0,small:0,height:0,by:-1,key:!1,choice:!1,halo:!1,brief:!1});let m=h.getBoundingClientRect();c.glow.x<.08&&(c.spread.x=c.spread.v=0),c.x=t===void 0?0:M(t-(m.left+m.width/2),-m.width/2,m.width/2),c.y=r===void 0?0:M(r-(m.top+m.height/2),-m.height/2,m.height/2),c.choice=!!n,c.halo=s,c.brief=o,c.height=(n??l??h).offsetHeight,c.small=n?0:1-dt(2,2.4,(l??h).offsetWidth/Math.max(c.height,1));let p=et(c.small,c.brief);return c.level=Math.min(Math.max(c.glow.x,0)+(n?p.select:1),p.stack),c.hold=p.hold,R(),c},Oo=(e,t,r)=>{let n=fe.get(e);if(!n)return!1;if(r){let m=n.glow.x!==0;return n.glow.x=n.glow.v=n.spread.x=n.spread.v=n.hold=0,m}let l=n.by!==-1||n.key||n.hold>0,s=n.hold>0;n.hold=Math.max(0,n.hold-t);let o=et(n.small,n.brief),h=He(n.glow,l?n.level:0,{omega:l?o.riseSpeed:o.fadeSpeed,zeta:1},t),c=He(n.spread,l||n.glow.x>.004?1:0,{omega:o.spreadSpeed,zeta:1},t);return s||h||c&&n.glow.x>.004},It=e=>{let t=fe.get(e);if(!t||t.glow.x<=.004)return;let r=et(t.small,t.brief),n=Math.max(.5,e.grow??1),l=M(t.spread.x),s=t.choice?r.selectReach+r.selectSpread*l:r.reach+r.spread*l;return{x:t.x/n,y:t.y/n,r:t.height*s,amount:Math.max(0,t.glow.x)*r.amount,blob:1,halo:t.halo?{around:"body",amount:r.halo}:void 0}},le=new Map,Wt=e=>{let t=le.get(e);return t||le.set(e,t={x:{x:0,v:0},y:{x:0,v:0},by:null,driftX:0,driftY:0,own:null,moved:"",scaled:""}),t},Ht=(e,t)=>{let r=e.getBoundingClientRect();return{x:r.left+r.width/2-t.x.x,y:r.top+r.height/2-t.y.x}},Vt=(e,t)=>{t.by=null,e.held=!1},zo=(e,t,r)=>{let n=le.get(e);if(!n&&e.grow===void 0)return!1;let l=$(e);if(!l)return!1;let s=n??Wt(e);s.by&&(e.pull!==!0||!B.on)&&Vt(e,s);let o=1,h=1,c=!1;if(r)s.x.x=s.x.v=s.y.x=s.y.v=s.driftX=s.driftY=0;else if(s.by||s.x.x!==0||s.y.x!==0||s.x.v!==0||s.y.v!==0||s.driftX!==0||s.driftY!==0){let G=Math.max(l.offsetWidth,1),S=Math.max(l.offsetHeight,1),U=Math.max(G,S),O=U<=B.smallUntil,z=0,L=0,w=s.by;if(w){let D=Ht(l,s),Be=O?w.nowX-w.x-(D.x-w.cx):w.nowX-M(w.nowX,D.x-G/2,D.x+G/2),Le=O?w.nowY-w.y-(D.y-w.cy):w.nowY-M(w.nowY,D.y-S/2,D.y+S/2),Ie=O?B.smallReach+B.smallReachPerPx*U:Math.min(B.reachMax,B.reach+B.reachPerPx*U);z=go(Be,Ie,B.resistance),L=go(Le,Ie,B.resistance),t>0&&(s.driftX+=((D.x-w.lastX)/t-s.driftX)*Math.min(1,t*B.driftIn),s.driftY+=((D.y-w.lastY)/t-s.driftY)*Math.min(1,t*B.driftIn)),w.lastX=D.x,w.lastY=D.y}else s.driftX=Math.abs(s.driftX)<1?0:s.driftX*Math.exp(-t*B.driftOut),s.driftY=Math.abs(s.driftY)<1?0:s.driftY*Math.exp(-t*B.driftOut);let oe=w?{omega:2*Math.PI/(B.follow+B.followPerPx*w.size),zeta:1}:{omega:2*Math.PI/B.release,zeta:1-B.releaseBounce},Me=He(s.x,z,oe,t),Xe=He(s.y,L,oe,t),lt=O?B.smallStretchMax:B.stretchMax,V=(D,Be,Le)=>Math.min(lt,B.stretch*Math.abs(D.x)/Be+B.stretchPerSpeed*Math.abs(D.v)+B.stretchPerDrift*Math.abs(Le)),me=V(s.x,G,s.driftX),_e=V(s.y,S,s.driftY);o=(1+me)/Math.sqrt(1+_e),h=(1+_e)/Math.sqrt(1+me),c=!!w||Me||Xe||s.driftX!==0||s.driftY!==0}let m=Math.abs(s.x.x)>.01||Math.abs(s.y.x)>.01,p=`${s.x.x.toFixed(3)}px`,g=`${s.y.x.toFixed(3)}px`,i=m?s.own?`calc(${s.own[0]} + ${p}) calc(${s.own[1]??"0px"} + ${g})`:`${p} ${g}`:"",b=e.grow??1,x=Math.abs(o-1)<1e-4&&Math.abs(h-1)<1e-4,f=x?b===1?"":b.toFixed(4):`${(b*o).toFixed(5)} ${(b*h).toFixed(5)}`;(i!==s.moved||f!==s.scaled)&&(c=!0),i!==s.moved&&(l.style.translate=s.moved=i),f!==s.scaled&&(l.style.scale=s.scaled=f);let E=e.pulled??(e.pulled={x:0,y:0,sx:1,sy:1});return E.x=m?s.x.x:0,E.y=m?s.y.x:0,E.sx=x?1:o,E.sy=x?1:h,c},Yt=e=>{let t=k.x-e.screenX,r=k.y-e.screenY,n=Math.hypot(t,r),l=e.cursorLight?k.mix:0;return{aim:l>0&&n>.5?Math.round(Math.atan2(r,t)*(360/Math.PI))*Math.PI/360:-Math.PI/2,mix:l}},qt=(e,t)=>{let r=W.on&&t.pointerLight!==!1?M(e.glow.x):0;if(r<=0)return null;let n=.2126*t.surface[0]+.7152*t.surface[1]+.0722*t.surface[2],l=e.onBlob&&e.blob?Math.max(e.blob.hx,e.blob.hy):Math.max(t.hx,t.hy),s=M(W.size*2*l,W.sizeMin,Math.max(W.sizeMin,W.sizeMax));return[e.x,e.y,s,r*M(xo(W.strengthDark,W.strength,dt(.25,.6,n)))]},tt=4,$t=Array.from({length:tt},(e,t)=>["uNear","uNearShape","uNearTint","uNearLine","uNearLook","uNearShade","uNearMirror","uNearGlow","uNearLight"].map(r=>`${r}[${t}]`)),Xo=Array.from({length:tt},(e,t)=>`uNearPair[${t}]`),Re=$t[0].length*4+2,yt=e=>e.refraction?e.strength*Math.max(0,e.tune?.mirror??1)*M((1-e.refraction.frost)/.4):0,_o=e=>{let t=e.reflection?M(e.reflection.height*y.reach,y.reachMin,Math.max(y.reachMin,y.reachMax)):0;return{deep:Math.max(.01,y.depth)*Math.max(1,Math.min(e.hx,e.hy,t||1/0)),reach:yt(e)>0&&e.reflection?t:0,soft:Math.max(0,y.soft)*t}},te=new Map,Mt=new Set,ot=!1,Io=(e,t)=>{let r=$(e);if(!r||!t||t.width<2||t.height<2)return null;let n=t.scale&&t.scale>0?t.scale:1,l=Math.max(0,Math.min(t.radius,t.hx-.5,t.hy-.5)),s=t.refraction?(t.band??0)*t.unit:0;return{v:e,m:t,host:r,g:n,sx:t.screenX,sy:t.screenY,x:t.screenX+t.bodyX*n,y:t.screenY,hx:Math.max(t.hx,.5*t.unit)*n,hy:Math.max(t.hy,.5*t.unit)*n,r:l*n,fr:Math.min(Math.max(l,s),Math.max(0,Math.min(t.hx,t.hy)-.5))*n,rest:Qo*t.unit*n,du:t.unit*n}},jt=e=>Number.parseInt(getComputedStyle(e).zIndex)||0,Wo=(e,t,r,n,l)=>{let s=1/e.du,o=t.m,h=o.refraction,c=o.border?Math.max(0,o.borderWidth??1):0,m=o.border??o.color;l.push((t.x-e.sx)*s,(t.y-e.sy)*s,t.hx*s,t.hy*s),l.push(t.r*s,t.fr*s,Math.max(r*s,.001),Math.max(o.bevel,2)*t.du*s),l.push(o.color[0],o.color[1],o.color[2],h?M(h.frost):0),l.push(m[0],m[1],m[2],c>0?M(o.borderAlpha??1):0),l.push((h?.refract??0)*t.du*s,h?1:0,c*t.g*s,Yt(o).aim),l.push(o.shadow*o.strength,o.shadowSoftness*t.du*s,o.shadowOffset*t.du*s,t.du*s);let p=_o(o),g=yt(e.m);l.push(p.deep*t.g*s,p.reach*t.g*s,p.soft*t.g*s,g>0?yt(o)/g:0);let i=o.glow??It(t.v);i?l.push((t.sx+i.x*t.g-e.sx)*s,(t.sy+i.y*t.g-e.sy)*s,i.r*t.g*s,Math.max(0,i.amount)):l.push(0,0,1,0);let b=ee.get(t.v),x=b?qt(b,o):null;x?l.push((t.sx+x[0]*t.g-e.sx)*s,(t.sy+x[1]*t.g-e.sy)*s,x[2]*t.g*s,x[3]):l.push(0,0,1,0);let[f,E]=[jt(e.host),jt(t.host)];l.push((f!==E?E>f:e.host.compareDocumentPosition(t.host)&Node.DOCUMENT_POSITION_FOLLOWING)?1:0,n)},Ho=e=>{let t=[],r=new Set;for(let o of ie){if(o.button!==!0||!o.visible)continue;r.add(o);let h=e.get(o);h===void 0&&e.set(o,h=o.lens(!1));let c=Io(o,h);c&&t.push(c)}Mt=r;let n=new Set,l=new Set,s=new Set;for(let o of t){let h=[];for(let i of t){if(i===o||o.host.contains(i.host)||i.host.contains(o.host))continue;let b=Zo(Math.min(o.rest,i.rest));if(b<=0)continue;let x=Math.max(Math.abs(i.x-o.x)-o.hx-i.hx,Math.abs(i.y-o.y)-o.hy-i.hy),f=b*(1-dt(.5,1,x/b));f>.05&&h.push({b:i,gap:x,k:f,join:(1-dt(b/4,b/2,x))*M(de.light)})}h.sort((i,b)=>i.gap-b.gap);let c=[],m=[];for(let{b:i,k:b,join:x}of h.slice(0,tt))Wo(o,i,b,x,c),m.push(i.host);let p=te.get(o.v);((p?.length??0)!==c.length||c.some((i,b)=>i!==p[b]))&&n.add(o.v),c.length?(te.set(o.v,c),s.add(o.v)):te.delete(o.v);let g=o.v.near??[];(g.length!==m.length||m.some(i=>!g.includes(i)))&&(o.v.near=m.length?m:void 0,l.add(o.v))}for(let o of[...te.keys()])s.has(o)||(te.delete(o),n.add(o));return{changed:n,regrouped:l}},St={grain:32,most:.85},Vo=(e,t,r,n,l,s)=>{let o=t.refraction;if(!o?.part||s||(o.blur??0)>0||(o.radial??0)>0||o.bezel&&o.bezel.depth>0||o.magnify<=-1||t.blob||t.droplet&&t.droplet.r>0||t.droplets?.length||e.button===!0&&de.on&&te.get(e)?.length)return null;let h=t.unit,c=o.magnify>=0?1:1/(1+o.magnify),m=Math.max(t.hx,h/2)+2,p=Math.max(t.hy,h/2)+2,g=Math.abs(o.refract)*(1+.35*Math.abs(o.dispersion))*h,i=Math.max(o.blurCenter,o.blurEdge)+Math.log2(Math.max(h*r/2.27,.001)),b=2**(Math.ceil(Math.max(i,0))+2)+4,x=(U,O,z)=>{let L=Math.max(0,Math.floor(M(U*r,0,z)-b)),w=Math.min(z,Math.ceil(M(O*r,0,z)+b)),oe=Math.min(z,Math.ceil((w-L)/St.grain)*St.grain);return[Math.max(0,Math.min(L,z-oe)),oe]},[f,E]=x(t.cx+Math.min(0,c*(t.bodyX-m))-g,t.cx+Math.max(0,c*(t.bodyX+m))+g,n),[G,S]=x(t.cy-c*p-g,t.cy+c*p+g,l);return E*S<St.most*n*l?{x:f,y:G,w:E,h:S}:null},Yo=(e,t)=>!e||!!t&&e.x<=t.x&&e.y<=t.y&&e.x+e.w>=t.x+t.w&&e.y+e.h>=t.y+t.h,Oe={pad:3,most:.85},qo=(e,t,r,n,l,s)=>{if(l||s||e.blob||e.droplet&&e.droplet.r>0||e.droplets?.length)return null;let o=e.unit,h=Math.max(e.hx/o,.5),c=Math.max(e.hy/o,.5),m=h,p=c,g=c;if(e.shadow*e.strength>0){let U=e.shadowSoftness,O=e.shadowOffset;if(!(U>0)||!Number.isFinite(O))return null;m=h+1.5*U,p=c+Math.max(0,U-O,1.5*U-1.6*O),g=c+Math.max(0,U+O,1.5*U+1.6*O)}let i=o*t,b=(e.cx+e.bodyX)/o,x=e.cy/o,f=Math.max(0,Math.floor((b-m)*i)-Oe.pad),E=Math.min(r,Math.ceil((b+m)*i)+Oe.pad),G=Math.max(0,Math.floor((x-p)*i)-Oe.pad),S=Math.min(n,Math.ceil((x+g)*i)+Oe.pad);return E>f&&S>G&&(E-f)*(S-G)<Oe.most*r*n?{x:f,y:G,w:E-f,h:S-G}:null},Et=(e,t,r,n,l=!1,s=!1)=>{let o=n!==void 0?n:e.lens(t),h=Ut.get(e);if(h||Ut.set(e,h={sent:[],box:""}),!o||o.width<2||o.height<2){e.ctx.clearRect(0,0,e.canvas.width,e.canvas.height),h.sent.length=0;return}let c=`${o.left}|${o.top}|${o.width}|${o.height}`;if(c!==h.box||e.canvas.style.width==="0px"){h.box=c;let u=e.canvas.style;u.left=`${o.left}px`,u.top=`${o.top}px`,u.width=`${o.width}px`,u.height=`${o.height}px`}let m=Math.min(window.devicePixelRatio||1,2),p=Math.max(2,Math.round(o.width*m)),g=Math.max(2,Math.round(o.height*m));(e.canvas.width!==p||e.canvas.height!==g)&&(e.canvas.width=p,e.canvas.height=g,h.sent.length=0);let i=o.unit,b=o.refraction,x=!0,f,E,G=!!b&&b.paint.length>1,S=Eo(o,m),U=b?.part?Vo(e,o,m,p,g,S):null;if(b){f=qe.get(e),f||qe.set(e,f={back:{tex:null,w:0,h:0},front:{tex:null,w:0,h:0},w:0,h:0,skip:0,at:0,held:null,near:-1/0});let u=performance.now(),I=f.w===p&&f.h===g&&f.skip===S,_=Yo(f.held,U);k.active&&Math.abs(k.x-o.screenX)<=o.width/2+bt.reach&&Math.abs(k.y-o.screenY)<=o.height/2+bt.reach&&(f.near=u);let q=s&&u-f.near>bt.after;if(x=!r&&I&&_&&(l||q||u-f.at<Fo),!x){let ae=S?Math.max(2,Math.ceil(p/2**S)):p,re=S?Math.max(2,Math.ceil(g/2**S)):g,N=Mo(ae,re,G?p:0,G?g:0);N.back.ctx.setTransform(1,0,0,1,0,0),N.back.ctx.clearRect(0,0,ae,re),S?N.back.ctx.setTransform(ae/o.width,0,0,re/o.height,0,0):N.back.ctx.setTransform(m,0,0,m,0,0),G&&N.front&&(N.front.ctx.setTransform(1,0,0,1,0,0),N.front.ctx.clearRect(0,0,p,g),N.front.ctx.setTransform(m,0,0,m,0,0)),x=b.paint(N.back.ctx,(N.front??At).ctx)===!1&&I&&_,x||(E=N,f.w=p,f.h=g,f.skip=S,f.at=u)}}ce.length=ke.length=Ge.length=0;let O=b?M((1-b.frost)/.4):0,z=o.strength*Math.max(0,o.tune?.mirror??1)*O,L=z>.001?o.reflection:void 0;if(t&&o.reflection&&!L){let u=se.get(e);u&&(u.due=!0)}let w,oe=!1,Me,Xe=-1;if(L){let u=se.get(e);u||(y.fade>0&&ft(),se.set(e,u={pic:{tex:null,w:0,h:0},was:{tex:null,w:0,h:0},next:{tex:null,w:0,h:0},since:0,over:0,even:!1,dx:0,dy:0,glance:null,w:0,h:0,at:0,left:0,top:0,reach:0,due:!0,timer:0,busy:!1})),Me=u;let I=u,_=M(L.height*y.reach,y.reachMin,Math.max(y.reachMin,y.reachMax)),q=Math.max(2,Math.ceil((o.width+2*_)*Q)),ae=Math.max(2,Math.ceil((o.height+2*_)*Q)),re=performance.now();if((t||L.live&&r||u.w!==q||u.h!==ae||u.reach!==_)&&(u.due=!0),!(u.due&&u.w&&e.around==="moving"&&!L.live)){if(u.due&&u.w&&Ke&&!L.live&&re-u.at<Lo)u.busy=!0;else if(u.due&&u.w&&re-u.at<mt)u.timer||(u.timer=window.setTimeout(()=>{I.timer=0,se.get(e)===I&&(e.repaint=!0,R())},mt-(re-u.at)));else if(u.due){u.due=!1,(he.canvas.width!==q||he.canvas.height!==ae)&&(he.canvas.width=q,he.canvas.height=ae);let N=he.ctx;N.setTransform(1,0,0,1,0,0),N.clearRect(0,0,q,ae),N.setTransform(Q,0,0,Q,_*Q,_*Q),L.paint(N,_),w=u,u.since&&re-u.since>=u.over&&je(u);let mo=Math.max(0,L.live?Math.min(y.fade,mt):y.fade),bo=u.pic.tex!==null&&u.w===q&&u.h===ae&&u.reach===_,Lt=mo>0?ko(he.canvas):null;bo&&Lt&&u.glance&&Ro(Lt,u.glance)&&ft()?(oe=!0,u.since=re,u.over=mo,u.even=!!L.live,u.dx=(o.left-u.left)*Q/q,u.dy=-(o.top-u.top)*Q/ae):bo||(u.since=0),u.glance=Lt,u.w=q,u.h=ae,u.at=re,u.left=o.left,u.top=o.top,u.reach=_,ct.push(u),x=!1}}if(u.since){x=!1;let N=(re-u.since)/u.over;Xe=N>=1?1:u.even?N:.5-.5*Math.cos(Math.PI*N),N<1&&$e.add(e)}d("uAroundBox",(u.left-o.left-u.reach)/i,(u.top-o.top-u.reach)/i,u.w/Q/i,u.h/Q/i),d("uAroundScale",Q*i),d("uReach",_/i)}else d("uAroundBox",0,0,1,1),d("uAroundScale",1),d("uReach",0);d("uTextured",b?1:0),d("uRefract",b?.refract??0),d("uMag",b?.magnify??0),d("uDisp",b?.dispersion??0),d("uBlurCenter",b?.blurCenter??0),d("uBlurEdge",b?.blurEdge??0),d("uBlurShift",Math.log2(Math.max(i*m/2.27,.001))),d("uFrost",b?.frost??0),d("uBackSkip",S),d("uFrostBlur",Math.max(0,b?.blur??0)/i),d("uFrostMix",M(b?.blurMix??1));let lt=Math.max(0,b?.radial??0);d("uRadial",lt*window.innerWidth/i,lt*window.innerHeight/i);let V=b?.bezel&&b.bezel.depth>0?b.bezel:void 0;d("uBezel",V?V.depth/i:0,V?V.bend/i:0,V?M(V.zoom??1,.25,8):1,V?Math.max(0,V.split??0):0),d("uBezelShine",V?M(V.shine??0):0),d("uCssPx",1/i),d("uSize",p,g),d("uRoom",Math.max(0,o.room?.x??0)*m,Math.max(0,o.room?.top??0)*m),d("uUnit",i*m),d("uDevicePx",1/(i*m)),d("uCenter",o.cx/i,o.cy/i),d("uHalf",Math.max(o.hx/i,.5),Math.max(o.hy/i,.5));let me=Math.max(0,Math.min(o.radius,o.hx-.5,o.hy-.5)/i);d("uRadius",me);let _e=b?V?V.depth/i:o.band??0:0;d("uBand",_e);let D=u=>Math.min(Math.max(u,_e),Math.max(0,(Math.min(o.hx,o.hy)-.5)/i));d("uFieldRadius",D(me));let[Be,Le,Ie,so]=o.corners?o.corners.map(u=>Math.max(0,Math.min(u,o.hx-.5,o.hy-.5)/i)):[me,me,me,me];d("uCorners",Be,Le,Ie,so),d("uFieldCorners",D(Be),D(Le),D(Ie),D(so)),d("uBodyX",o.bodyX/i),d("uDrop",(o.droplet?.x??0)/i,(o.droplet?.r??0)/i,(o.droplet?.k??0)/i);let Fe=o.droplets,io=Fe?Math.min(wo.length,Fe.length):0;d("uDropCount",io);for(let u=0;u<io;u++)d(wo[u],Fe[u].x/i,Fe[u].y/i,Fe[u].r/i,Fe[u].k/i);let X=o.blob;d("uBlob",(X?.x??0)/i,(X?.y??0)/i,(X?.hx??0)/i,(X?.hy??0)/i),d("uBlobShape",(X?.r??0)/i,(X?.k??0)/i),d("uBlobNeck",(X?.neck?.x??0)/i,(X?.neck?.w??0)/i),d("uBlobFade",X?.fade?.amount??0,X?.fade?.reach??.5);let ue=X?.material;d("uBlobMat",M(ue?.frost??0),Math.max(0,ue?.blur??0)/i,Math.max(.05,ue?.bendCurve??1.6),.35*Math.max(.05,ue?.bendDepth??1)),d("uBlobLine",Math.max(0,ue?.borderWidth??0)/i,M(ue?.borderAlpha??0),ue?1:0,M(ue?.borderShade??1));let kt=ue?.color??o.color;d("uBlobLook",kt[0],kt[1],kt[2],Math.max(0,ue?.saturation??o.tune?.saturation??1)),d("uBevel",Math.max(o.bevel,2));let J=o.tune??{};d("uRim",.55*o.strength*(J.rim??1)),d("uCaustic",.08*o.strength*(J.caustic??1)),d("uInner",.1*o.strength*(J.inner??1)),d("uTopRefl",.3*o.strength*(J.reflection??1)),d("uTopBase",.02*o.strength*(J.reflection??1)),d("uRimWidth",Math.max(.05,J.rimWidth??1)),d("uFresnel",.02*(J.fresnel??1));let lo=o.reflection?M(o.reflection.height*y.reach,y.reachMin,Math.max(y.reachMin,y.reachMax)):0,jo=Math.max(.01,y.depth)*Math.max(1,Math.min(o.hx,o.hy,lo||1/0))/i;d("uMirror",M(y.line)*z,y.band*z,jo,M(y.dim)),d("uSoft",Math.max(0,y.soft)*lo/i);let Rt=Math.max(y.near+y.mid+y.far,.001);d("uSeen",y.near/Rt,y.mid/Rt,y.far/Rt,Math.max(0,y.gain)),d("uBounce",Math.max(0,y.bounce),M(y.tint)*O),d("uFall",Math.max(.05,y.fall)),d("uUnder",Math.max(0,y.under),Math.max(y.under+.001,y.underFull)),d("uBendCurve",Math.max(.05,J.bendCurve??1.6)),d("uEdgeBand",.35*Math.max(.05,J.bendDepth??1)),d("uSaturation",Math.max(0,J.saturation??1)),d("uFrostEdge",Math.max(.05,J.frostEdge??1)),d("uShadow",o.shadow*o.strength),d("uShadowSoft",o.shadowSoftness),d("uShadowOffset",o.shadowOffset),d("uShadowFlush",o.shadowFlush?1:0),d("uSurface",...o.surface),d("uColor",...o.color),d("uEdgeClear",o.edgeClear),d("uBorder",...o.border??o.color);let Bt=o.outline&&o.outline.alpha>0?Math.max(0,o.outline.width):0;d("uBorderWidth",o.border?(Math.max(0,o.borderWidth??1)+Bt)/i:0),d("uOutline",...o.outline?.color??o.color,Bt?M(o.outline.alpha):0),d("uOutlineWidth",Bt/i),d("uBorderAlpha",M(o.borderAlpha??1));let{aim:uo,mix:Ko}=Yt(o);d("uLightDir",Math.cos(uo),Math.sin(uo)),d("uLightMix",Ko);let be=o.glow??It(e);d("uGlow",(be?.x??0)/i,(be?.y??0)/i,(be?.r??0)/i,Math.max(0,be?.amount??0)),d("uGlowHalo",be?.halo?be.halo.around==="blob"&&X?2:1:0,M(be?.halo?.amount??0)),d("uGlowBlob",M(be?.blob??1));let T=ee.get(e),Se=o.lightOf&&o.lightOf!==e?ee.get(o.lightOf):void 0;if(Se)T={...Se,x:Se.x+Se.sx-Se.bodyX-o.screenX,y:Se.y+Se.sy-o.screenY};else if(W.on&&o.pointerLight!==!1){if(!T){let I=$(e);T={glow:{x:0,v:0},x:0,y:0,press:!1,key:!1,free:!!I&&getComputedStyle(I).pointerEvents==="none",sx:0,sy:0,hx:0,hy:0,bodyX:0,blob:null,onBlob:!1},ee.set(e,T)}T.sx=o.screenX+o.bodyX,T.sy=o.screenY,T.hx=o.hx,T.hy=o.hy,T.bodyX=o.bodyX,T.blob=X?{x:X.x,y:X.y,hx:X.hx,hy:X.hy}:null;let u=T.press||A.id!==-1&&Xt(e,T)&&Do(e);u!==T.press&&(vt=!0,u&&(T.x=A.x-o.screenX,T.y=A.y-o.screenY,T.onBlob=zt(T)&&(Math.abs(A.x-T.sx)>T.hx||Math.abs(A.y-T.sy)>T.hy))),T.press=u}let We=T?qt(T,o):null;We?d("uLight",We[0]/i,We[1]/i,We[2]/i,We[3]):d("uLight",0,0,1,0);let we=e.button===!0&&de.on?te.get(e):void 0,ut=we?Math.min(tt,we.length/Re):0;d("uNearCount",ut),ut&&d("uNearFade",Math.max(.01,de.lightFade));for(let u=0;u<ut;u++){let I=$t[u];for(let _=0;_<I.length;_++){let q=u*Re+_*4;d(I[_],we[q],we[q+1],we[q+2],we[q+3])}d(Xo[u],we[u*Re+Re-2],we[u*Re+Re-1])}if(x&&h.sent.length===ce.length&&ce.every((u,I)=>u===h.sent[I]))return;h.sent=ce.slice(),(v.width<p||v.height<g)&&(v.width=Math.max(v.width,p),v.height=Math.max(v.height,g)),a.viewport(0,0,p,g),a.activeTexture(a.TEXTURE0),f&&E?f.held=ve(f.back,E.back.canvas,!0,U):a.bindTexture(a.TEXTURE_2D,f?.back.tex??Pe.back),a.activeTexture(a.TEXTURE1),f&&E?.front&&G?ve(f.front,E.front.canvas,!1):a.bindTexture(a.TEXTURE_2D,G&&f?.front.tex||Pe.front),w&&oe?([w.pic,w.was]=[w.was,w.pic],a.activeTexture(a.TEXTURE5),ve(w.next,he.canvas,!0)):w&&(a.activeTexture(w.since?a.TEXTURE5:a.TEXTURE2),ve(w.since?w.next:w.pic,he.canvas,!0)),Me?.since&&(Xe>=1?je(Me):Bo(Me,Xe,p,g)),a.activeTexture(a.TEXTURE2),a.bindTexture(a.TEXTURE_2D,Me?.pic.tex||Pe.back),No();let ho=b&&!X?.material?Math.max(0,b.blur??0)*Math.min(1,Math.max(.05,J.frostEdge??1))*m:0,pe=ho>=Je.sigma&&4*o.hx*o.hy*m*m>=Je.area?Math.min(Je.most,Math.floor(ho/Je.texel)):0,co=pe>=2?Math.ceil(p/pe)+1:0,fo=pe>=2?Math.ceil(g/pe)+1:0;if(pe>=2&&Co(co,fo)){let u=1/(pe*C.w),I=1/(pe*C.h);a.activeTexture(a.TEXTURE3),a.bindTexture(a.TEXTURE_2D,Pe.front),a.bindFramebuffer(a.FRAMEBUFFER,C.fbo),a.invalidateFramebuffer(a.FRAMEBUFFER,[a.COLOR_ATTACHMENT0]),a.viewport(0,0,co,fo),a.uniform4f(pt,1,pe,u,I),a.drawArrays(a.TRIANGLES,0,3),a.bindFramebuffer(a.FRAMEBUFFER,null),a.viewport(0,0,p,g),a.bindTexture(a.TEXTURE_2D,C.tex),a.uniform4f(pt,2,pe,u,I),gt=2}else gt&&(a.uniform4f(pt,0,1,0,0),gt=0);let Y=qo(o,m,p,g,ut,!!be?.halo);Y&&(a.enable(a.SCISSOR_TEST),a.scissor(Y.x,g-Y.y-Y.h,Y.w,Y.h)),a.drawArrays(a.TRIANGLES,0,3),e.ctx.clearRect(0,0,p,g),Y?(a.disable(a.SCISSOR_TEST),e.ctx.drawImage(v,Y.x,v.height-g+Y.y,Y.w,Y.h,Y.x,Y.y,Y.w,Y.h)):e.ctx.drawImage(v,0,v.height-g,p,g,0,0,p,g),e.drawn?.()},ze=new Set,Kt=e=>{let t=!1;for(let r of[...ze])r(e)?t=!0:ze.delete(r);return t},at=!1,rt=0,Jt=e=>{let t=rt?Math.min((e-rt)/1e3,.03333333333333333):.016666666666666666;rt=e,at=Kt(t),at?requestAnimationFrame(Jt):rt=0},Zt=()=>{at||!ze.size||(at=!0,requestAnimationFrame(Jt))},nt=0,st=0,$o=e=>{if(nt=0,Ze)return;let t=st?Math.min((e-st)/1e3,1/30):1/60;st=e;let r=Ot.matches,n=k.active&&!r?1:0,l=k.mix;k.mix+=(n-k.mix)*Math.min(1,t*6),Math.abs(k.mix-n)<.002&&(k.mix=n);let s=k.moved||k.mix!==l;k.moved=!1;let o=k.mix!==n;Ke=Gt||o,Kt(t)&&(o=Ke=!0);let h=de.on;if(!h&&te.size){for(let i of te.keys())i.near=void 0,i.dirty=!0;te.clear()}let c=[],m=!1,p=!1,g=ot;ot=!1;for(let i of ie){let b=i.step(t,r),x=zo(i,t,r),f=b||x,E=Uo(i,t,r),G=Oo(i,t,r),S=E||G;(f||S)&&(o=Ke=!0);let U=h&&i.button===!0;U&&i.visible!==Mt.has(i)&&(g=!0);let O=$e.delete(i);if(!i.visible)continue;let z=i.repaint===!0;if(i.around==="changed"){let L=se.get(i);L&&m?p=!0:(i.around=void 0,L&&(m=O=L.due=!0))}if(f||S||i.dirty||z||s||O){let L=!(f||S||i.dirty||z||s),w=i.dirty;i.dirty=!1,i.repaint=!1;let oe=!(f||S||w||z);U?c.push({v:i,refresh:w,repaint:f||w||z,kept:L,lightOnly:oe}):Et(i,w,f||w||z,void 0,L,oe)}}if(h&&(c.length||g)){let i=new Map;for(let f of c)i.set(f.v,f.v.lens(f.refresh));let{changed:b,regrouped:x}=Ho(i);for(let f of c)Et(f.v,f.refresh,f.repaint||x.has(f.v),i.get(f.v),f.kept,f.lightOnly&&!b.has(f.v)&&!x.has(f.v));for(let f of b)f.visible&&!c.some(E=>E.v===f)&&Et(f,!1,x.has(f),i.get(f))}if(vt&&(o=!0),vt=!1,o)for(let i of ct)i.busy=!0;if(ct.length=0,Gt=o,o)R();else{nt||(st=0);let i=!1;for(let[b,x]of se)x.busy&&(x.busy=!1,x.due=!0,x.at=0,b.repaint=!0,i=!0);i&&R()}($e.size||p)&&R()},R=()=>{!nt&&!Ze&&(nt=requestAnimationFrame($o))},it=()=>{for(let e of ie)e.dirty=!0;R()},Qt=120,j={at:0,timer:0,boxes:new Set,beside:new Set},eo=()=>{let e=Qt-(performance.now()-j.at);if(e>1){j.timer=window.setTimeout(eo,e);return}j.timer=0,j.boxes.clear();let t=!1;for(let r of j.beside)ie.has(r)&&(r.around="changed",t=!0);j.beside.clear(),t&&R()};window.addEventListener("scroll",e=>{let t=e.target instanceof Element?e.target:null;if(!(!t||!se.size)){if(!j.boxes.has(t)){j.boxes.add(t);let r;for(let[n,l]of se){if(!n.visible||!l.w||j.beside.has(n)||t.contains(n.canvas))continue;r??=t.getBoundingClientRect();let s=n.canvas.getBoundingClientRect();r.right>s.left-l.reach&&r.left<s.right+l.reach&&r.bottom>s.top-l.reach&&r.top<s.bottom+l.reach&&(j.beside.add(n),n.around="moving")}}j.at=e.timeStamp,j.timer||(j.timer=window.setTimeout(eo,Qt))}},{passive:!0,capture:!0}),window.addEventListener("pointermove",e=>{e.pointerType==="mouse"&&(k.x=e.clientX,k.y=e.clientY,k.active=!0,k.moved=!0,R())},{passive:!0}),document.documentElement.addEventListener("pointerleave",()=>{k.active=!1,k.moved=!0,R()}),window.addEventListener("pointerdown",e=>{if(!B.on||e.button!==0||Ot.matches||!(e.target instanceof Node)||Ft.has(e))return;let t=null,r=null;for(let s of ie){let o=$(s);if(!(s.pull!==!0||!o||!o.contains(e.target)||o.matches(':disabled, [data-disabled], [aria-disabled="true"]'))){if(le.get(s)?.by)return;(!r||r.contains(o))&&(t=s,r=o)}}if(!t||!r)return;let n=Wt(t);if(!n.moved){let s=getComputedStyle(r).translate;n.own=!s||s==="none"?null:s.split(" ")}let l=Ht(r,n);n.by={id:e.pointerId,x:e.clientX,y:e.clientY,nowX:e.clientX,nowY:e.clientY,cx:l.x,cy:l.y,lastX:l.x,lastY:l.y,size:Math.max(r.offsetWidth,r.offsetHeight)},n.driftX=n.driftY=0,t.held=!0,R()},{passive:!0,capture:!0}),window.addEventListener("pointermove",e=>{for(let t of le.values())t.by?.id===e.pointerId&&(t.by.nowX=e.clientX,t.by.nowY=e.clientY,R())},{passive:!0,capture:!0});let to=e=>{for(let[t,r]of le)r.by?.id===e.pointerId&&(Vt(t,r),R())};window.addEventListener("pointerup",to,{passive:!0,capture:!0}),window.addEventListener("pointercancel",to,{passive:!0,capture:!0});let Tt=()=>{k.moved=!0,R()};window.addEventListener("pointermove",e=>{!W.on||e.pointerId!==A.id||(A.x=e.clientX,A.y=e.clientY,A.over=e.target,Tt())},{passive:!0,capture:!0}),window.addEventListener("pointerdown",e=>{!W.on||e.button!==0||Ft.has(e)||(A.x=e.clientX,A.y=e.clientY,A.over=e.target,A.id=e.pointerId,Tt())},{passive:!0,capture:!0});let oo=e=>{if(e.pointerId===A.id){A.id=-1;for(let t of ee.values())t.press=!1;Tt()}};window.addEventListener("pointerup",oo,{passive:!0,capture:!0}),window.addEventListener("pointercancel",oo,{passive:!0,capture:!0}),window.addEventListener("pointerdown",e=>{if(e.button!==0||Ft.has(e)||!(e.target instanceof Node))return;let t=e.target instanceof Element?e.target.closest(_t):null,r=t&&!t.matches('[data-disabled], [aria-disabled="true"]')?t:null,n=null,l=null;for(let o of ie){let h=$(o);!h||h.matches(':disabled, [data-disabled], [aria-disabled="true"]')||(o.button===!0?!(o.pressArea??h).contains(e.target):!r||o.choices===!1||!o.visible||!h.contains(r))||(!l||l.contains(h))&&(n=o,l=h)}let s=n&&Ue(n,e.clientX,e.clientY,n.button===!0?void 0:r??void 0);s&&(s.by=e.pointerId)},{passive:!0,capture:!0});let ao=e=>{for(let t of fe.values())t.by===e.pointerId&&(t.by=-1,R())};window.addEventListener("pointerup",ao,{passive:!0,capture:!0}),window.addEventListener("pointercancel",ao,{passive:!0,capture:!0});let ro=e=>{if(e.key!==" "&&e.key!=="Enter")return;let t=e.type==="keydown";if(t&&e.repeat)return;if(!t){for(let h of fe.values())h.key=!1;return R()}let r=document.activeElement;if(!r)return;let n=r.closest(_t),l=n&&!n.matches('[data-disabled], [aria-disabled="true"]')?n:null,s=null,o=null;for(let h of ie){let c=$(h);if(!(!c||c.matches(':disabled, [data-disabled], [aria-disabled="true"]')))if(h.button===!0){if(!r.contains(h.canvas))continue;let m=Ue(h);m&&(m.key=!0)}else l&&h.choices!==!1&&h.visible&&c.contains(l)&&(!o||o.contains(c))&&(s=h,o=c)}if(s&&l){let h=l.getBoundingClientRect(),c=Ue(s,h.left+h.width/2,h.top+h.height/2,l);c&&(c.key=!0)}R()};window.addEventListener("keydown",ro,!0),window.addEventListener("keyup",ro,!0),window.addEventListener("focusout",()=>{for(let e of fe.values())e.key=!1;R()},!0);let no=e=>{if(e.key!==" "&&e.key!=="Enter")return;let t=e.type==="keydown";if(t&&(!W.on||e.repeat))return;let r=document.activeElement;for(let[n,l]of ee){let s=t&&!l.free&&!!r&&r.contains(n.canvas);s&&!l.key&&!l.press&&(l.x=l.bodyX,l.y=0),l.key=s}R()};return window.addEventListener("keydown",no,!0),window.addEventListener("keyup",no,!0),window.addEventListener("focusout",()=>{for(let e of ee.values())e.key=!1;R()},!0),new MutationObserver(it).observe(document.documentElement,{attributes:!0,attributeFilter:["class","data-theme","style"]}),new MutationObserver(it).observe(document.body,{attributes:!0,attributeFilter:["data-theme"],subtree:!0}),window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change",it),window.addEventListener("resize",it,{passive:!0}),v.addEventListener("webglcontextlost",()=>{Ze=!0;for(let e of ie)e.lost(),e.ctx.clearRect(0,0,e.canvas.width,e.canvas.height);for(let[e,t]of le){let r=$(e);e.held=!1,r&&t.moved&&(r.style.translate=""),r&&t.scaled&&(r.style.scale="")}le.clear(),Zt(),ht=void 0}),{add:e=>{ie.add(e),ot=!0,R()},remove:e=>{ie.delete(e),ee.delete(e),fe.delete(e),e.button===!0&&(ot=!0,R()),te.delete(e),Mt.delete(e),e.near=void 0;let t=le.get(e);if(t){le.delete(e),e.held=!1;let l=$(e);l&&t.moved&&(l.style.translate=""),l&&t.scaled&&(l.style.scale="")}let r=se.get(e);r&&(se.delete(e),$e.delete(e),clearTimeout(r.timer),a.deleteTexture(r.pic.tex),a.deleteTexture(r.was.tex),a.deleteTexture(r.next.tex));let n=qe.get(e);n&&(qe.delete(e),a.deleteTexture(n.back.tex),a.deleteTexture(n.front.tex))},wake:R,light:(e,t)=>{e.button===!0||t?.press?Ue(e,void 0,void 0,void 0,t?.on,t?.press===!0&&e.button!==!0,t?.brief):Ue(e,void 0,void 0,t?.on??$(e)??void 0,void 0,!1,t?.brief)},lit:e=>(fe.get(e)?.glow.x??0)>.004||(ee.get(e)?.glow.x??0)>.004,drive:e=>(ze.add(e),Ze?Zt():R(),()=>{ze.delete(e)}),resolveColor:Go}}var ht;function ra(){return typeof window>"u"?null:(ht===void 0&&(ht=aa()),ht)}export{ra as getGlassEngine};
