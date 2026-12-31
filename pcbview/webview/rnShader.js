/**
 * PCB_V5 RasterNextShaderSources triangle VS/FS (kind 1/3/5/9 + DirectZoom uniforms).
 * GLSL 300 es port of the geometry branches; object-style matrix / hatch / halo omitted.
 */
export const RN_VS = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec2 aPos;
layout(location = 1) in vec4 aAux;
layout(location = 2) in vec2 aLocal;
layout(location = 3) in uint aKindObj;
uniform mat4 uMat;
uniform float uScale;
uniform float uLodMinPx;
uniform float uSkipTips;
uniform highp sampler2D uObjTex;
uniform highp sampler2D uClassTex;
uniform highp int uObjTexW;
out vec4 vColor;
out vec2 vLocal;
out vec4 vGeomAux;
out float vKind;
out float vVisible;
out float vObjIdx;
out float vHasObjectStyle;

void main() {
  float aKindPacked = float(aKindObj & 0xFFu);
  float aKind = aKindPacked;
  if (aKindPacked > 29.5 && aKindPacked < 33.5) {
    aKind = 3.0 + (aKindPacked - 30.0) * 0.1;
  } else if (aKindPacked > 33.5 && aKindPacked < 34.5) {
    aKind = 3.4;
  } else if (aKindPacked > 34.5 && aKindPacked < 35.5) {
    aKind = 3.5;
  } else if (aKindPacked > 35.5 && aKindPacked < 36.5) {
    aKind = 3.6;
  }
  float aObj = -1.0;
  if ((aKindObj & 0xFFFFFF00u) != 0xFFFFFF00u) {
    aObj = float(int(aKindObj >> 8u));
  }
  vec2 docPos = aPos;
  vec2 localOut = aLocal;
  bool lodCull = false;
  if (uScale > 0.0) {
    if (aKind > 0.5 && aKind < 1.5) {
      float padMm = 1.5 / uScale;
      vec2 rMm = max(vec2(aAux.r, aAux.g), vec2(1e-6));
      vec2 center = aPos - aLocal * rMm;
      vec2 rExp = rMm + vec2(padMm);
      docPos = center + aLocal * rExp;
      localOut = aLocal * (rExp / rMm);
      if (uSkipTips > 0.5 && aAux.a > 0.5) {
        lodCull = true;
      } else if (uLodMinPx > 0.0 && aAux.b < 0.5) {
        float diamPx = max(aAux.r, aAux.g) * 2.0 * uScale;
        if (diamPx < uLodMinPx) {
          lodCull = true;
        }
      }
    } else if (aKind > 8.5 && aKind < 9.5) {
      float rad = max(aAux.r, 1e-6);
      float hw = abs(aAux.g);
      float padMm = 1.5 / uScale;
      float R = rad + hw;
      float Rexp = R + padMm;
      vec2 center = aPos - aLocal * R;
      docPos = center + aLocal * Rexp;
      localOut = aLocal * (Rexp / max(R, 1e-6));
      if (uLodMinPx > 0.0 && aAux.g > 0.0) {
        float widthPx = hw * 2.0 * uScale;
        if (widthPx < uLodMinPx) {
          lodCull = true;
        }
      }
    } else if (aKind > 2.5 && aKind < 3.65) {
      if (uSkipTips > 0.5 && aKind < 3.35) {
        lodCull = true;
      } else if (uLodMinPx > 0.0) {
        float labelHeightPx = abs(aAux.a) * 2.0 * uScale;
        if (labelHeightPx < uLodMinPx) {
          lodCull = true;
        }
      }
    } else if (aKind > 5.5 && aKind < 6.5) {
      // 板字笔画的局部 X 沿线段，向外扩一像素容纳抗锯齿边缘。
      float halfLen = length(aAux.xy);
      vec2 axis = halfLen > 0.0 ? aAux.xy / halfLen : vec2(1.0, 0.0);
      localOut = aLocal * (vec2(halfLen, 0.0) + aAux.z + 1.0 / uScale);
      docPos = aPos + axis * localOut.x + vec2(-axis.y, axis.x) * localOut.y;
      lodCull = aAux.w * uScale < uLodMinPx;
    } else if (aKind > 4.5 && aKind < 5.5) {
      float halfPx = aAux.r * uScale;
      if (uLodMinPx > 0.0 && aAux.b < 0.5 && halfPx * 2.0 < uLodMinPx) {
        lodCull = true;
      }
    }
  }
  bool labelNdcClipReady = false;
  if (!lodCull && (aKind > 2.5 && aKind < 3.65)) {
    vec2 center = docPos;
    float c = aAux.r;
    float s = aAux.g;
    vec2 local = aAux.ba;
    vec2 stackUp = vec2(-s, c);
    vec4 clipProbe = uMat * vec4(center, 0.0, 1.0);
    vec4 clipDocUp0 = uMat * vec4(center + vec2(0.0, 0.02), 0.0, 1.0);
    if (clipDocUp0.y * clipProbe.w < clipProbe.y * clipDocUp0.w) {
      vec2 docTan = vec2(c, s);
      vec2 docCorner = center + local.x * docTan + local.y * stackUp;
      gl_Position = uMat * vec4(docCorner, 0.0, 1.0);
    } else {
      const float kBasisEps = 0.02;
      vec4 clipC = uMat * vec4(center, 0.0, 1.0);
      vec2 ndcC = clipC.xy / max(clipC.w, 1e-6);
      vec4 clipT = uMat * vec4(center + vec2(c, s) * kBasisEps, 0.0, 1.0);
      vec4 clipU = uMat * vec4(center + vec2(-s, c) * kBasisEps, 0.0, 1.0);
      vec2 ndcTan = (clipT.xy / max(clipT.w, 1e-6) - ndcC) / kBasisEps;
      vec2 ndcUp = (clipU.xy / max(clipU.w, 1e-6) - ndcC) / kBasisEps;
      // Tip labels (kind<3.35): det/正立校正，保持可读。
      // 板上丝印/普通文字 (kind>=3.4)：随视图水平镜像即可，勿翻 ndcUp（否则上下颠倒）。
      if (aKind < 3.35) {
        float det = ndcTan.x * ndcUp.y - ndcTan.y * ndcUp.x;
        if (det < 0.0) {
          ndcUp = -ndcUp;
        }
        if (ndcUp.y < 0.0 && abs(ndcUp.y) >= abs(ndcUp.x)) {
          ndcTan = -ndcTan;
          ndcUp = -ndcUp;
        }
      }
      vec2 ndcPos = ndcC + local.x * ndcTan + local.y * ndcUp;
      gl_Position = vec4(ndcPos * clipC.w, 0.0, clipC.w);
    }
    docPos = center;
    labelNdcClipReady = true;
  }
  if (!labelNdcClipReady) {
    gl_Position = uMat * vec4(docPos, 0.0, 1.0);
  }
  float depthZ = 0.0;
  if (aKind > 2.5 && aKind < 3.65) {
    depthZ = 0.0;
  } else if (!lodCull && aObj > -0.5 && uObjTexW > 0) {
    int oi = int(aObj + 0.5);
    int col0 = oi % uObjTexW;
    int rowBase = (oi / uObjTexW) * 18;
    float layerCid = texelFetch(uObjTex, ivec2(col0, rowBase + 5), 0).g;
    if (layerCid > 0.5) {
      depthZ = texelFetch(uClassTex, ivec2(0, int(layerCid + 0.5) * 4 + 3), 0).r;
    }
  }
  if (lodCull) {
    gl_Position.z = gl_Position.w;
  } else {
    gl_Position.z = depthZ * gl_Position.w;
  }
  vLocal = localOut;
  if (aKind > 8.5 && aKind < 9.5) {
    vGeomAux = vec4(aAux.r, abs(aAux.g), aAux.b, aAux.a);
  } else if (aKind > 5.5 && aKind < 6.5) {
    vGeomAux = vec4(length(aAux.xy), aAux.z, 0.0, 0.0);
  } else {
    vGeomAux = vec4(0.0);
  }
  vKind = aKind;
  vObjIdx = aObj;
  vHasObjectStyle = (!lodCull && aObj > -0.5) ? 1.0 : 0.0;
  if (lodCull) {
    vVisible = 0.0;
    vColor = vec4(0.0);
  } else {
    vVisible = 1.0;
    vColor = vec4(1.0);
  }
}
`

export const RN_FS = `#version 300 es
precision highp float;
precision highp int;
in vec4 vColor;
in vec2 vLocal;
in vec4 vGeomAux;
in float vKind;
in float vVisible;
in float vObjIdx;
in float vHasObjectStyle;
uniform sampler2D uAtlas;
uniform sampler2D uObjTex;
uniform sampler2D uClassTex;
uniform highp int uObjTexW;
uniform float uGrayMode;
uniform float uScale;
out vec4 fragColor;

vec3 toGrayRgb(vec3 rgb) {
  float y = dot(rgb, vec3(0.299, 0.587, 0.114));
  return vec3(y);
}

float hatchLineMask(vec2 fragPx, float angleDeg, float lineW, float spacing) {
  float rad = radians(angleDeg);
  vec2 n = vec2(-sin(rad), cos(rad));
  float d = dot(fragPx, n);
  float m = mod(d + spacing * 0.5, spacing);
  return step(m, lineW);
}

float triEdgeDistPx(vec2 bary) {
  float e0 = bary.x / max(fwidth(bary.x), 1e-6);
  float e1 = bary.y / max(fwidth(bary.y), 1e-6);
  float e2 = (1.0 - bary.x - bary.y) / max(fwidth(1.0 - bary.x - bary.y), 1e-6);
  return min(e0, min(e1, e2));
}

float lineRibbonOuterDistPx(vec2 acrossAlong) {
  float halfSpanX = max(abs(fwidth(acrossAlong.x)) * 0.5, 1e-6);
  float halfSpanY = max(abs(fwidth(acrossAlong.y)) * 0.5, 1e-6);
  float distSidePx = (1.0 - abs(acrossAlong.x)) / halfSpanX;
  float distEndPx = min(acrossAlong.y, 1.0 - acrossAlong.y) / halfSpanY;
  return min(distSidePx, distEndPx);
}

void main() {
  float vis = vVisible;
  float layerVis = 1.0;
  vec4 baseColor = vColor;
  float tipLabelDispMode = 2.0;
  float ownerAlpha = 1.0;
  float hasLayerFillStyle = 0.0;
  float dispMode = 2.0;
  float fillPat = 0.0;
  float hatchAng = 45.0;
  float hatchLw = 1.0;
  float hatchSp = 5.0;
  if (vHasObjectStyle > 0.5 && uObjTexW > 0 && vObjIdx > -0.5) {
    int oi = int(vObjIdx + 0.5);
    int col0 = oi % uObjTexW;
    int rowBase = (oi / uObjTexW) * 18;
    vec4 ovColor = texelFetch(uObjTex, ivec2(col0, rowBase + 0), 0);
    vec4 ovFlg = texelFetch(uObjTex, ivec2(col0, rowBase + 1), 0);
    vis = ovFlg.r;
    ownerAlpha = ovColor.a;
    float layerCid = texelFetch(uObjTex, ivec2(col0, rowBase + 5), 0).g;
    if (layerCid > 0.5) {
      int cidLv = int(layerCid + 0.5);
      layerVis = texelFetch(uClassTex, ivec2(0, cidLv * 4 + 1), 0).r;
    }
    if (layerCid > 0.5 && ovFlg.g > 0.5) {
      int cid = int(layerCid + 0.5);
      int clsRow = cid * 4;
      vec4 clsColor = texelFetch(uClassTex, ivec2(0, clsRow + 0), 0);
      vec4 clsFlg = texelFetch(uClassTex, ivec2(0, clsRow + 1), 0);
      vec4 clsHatch = texelFetch(uClassTex, ivec2(0, clsRow + 2), 0);
      dispMode = clsFlg.b;
      fillPat = clsFlg.a;
      hatchAng = clsHatch.r;
      hatchLw = max(clsHatch.g, 0.5);
      hatchSp = max(clsHatch.b, 1.0);
      hasLayerFillStyle = 1.0;
      if (clsFlg.r > 0.5 || clsColor.a > 0.01) {
        baseColor = clsColor;
        ownerAlpha = clsColor.a;
      } else {
        baseColor = ovColor;
      }
    } else if (vKind > 2.5 && vKind < 3.65) {
      if (vKind > 3.35) {
        vis = ovFlg.r;
        baseColor = ovColor;
        tipLabelDispMode = 2.0;
      } else {
        int tipCh = int(floor((vKind - 3.0) * 10.0 + 0.5));
        tipCh = clamp(tipCh, 0, 3);
        int tipClassRow = 8 + tipCh * 2;
        int tipColorRow = tipClassRow + 1;
        vec4 ovToolTipClass = texelFetch(uObjTex, ivec2(col0, rowBase + tipClassRow), 0);
        vec4 ovToolTipColor = texelFetch(uObjTex, ivec2(col0, rowBase + tipColorRow), 0);
        vis = ovFlg.r * ovToolTipClass.a;
        baseColor = ovToolTipColor;
        baseColor.a = min(baseColor.a, ownerAlpha);
        tipLabelDispMode = ovToolTipClass.r;
        if (uGrayMode > 0.5) {
          baseColor.rgb = toGrayRgb(baseColor.rgb);
        }
      }
    } else if (ovFlg.g > 0.5) {
      baseColor = ovColor;
    } else {
      baseColor = ovColor;
    }
  }
  if (vKind < 7.5 && vHasObjectStyle < 0.5) {
    discard;
  }
  vis *= layerVis;
  if (vis < 0.5) {
    discard;
  }
  if (uGrayMode > 0.5 && !(vKind > 2.5 && vKind < 3.35)) {
    baseColor.rgb = toGrayRgb(baseColor.rgb);
  }
  vec3 layerRgb = baseColor.rgb * baseColor.a;
  float circleEdgeCov = 1.0;
  float circleDistIn = 1.0;
  if (vKind > 0.5 && vKind < 1.5) {
    float rr = length(vLocal);
    float dr = max(fwidth(rr), 1e-6);
    circleDistIn = (1.0 - rr) / dr;
    circleEdgeCov = smoothstep(-0.75, 0.75, circleDistIn);
    if (hasLayerFillStyle > 0.5 && dispMode > 0.5 - 1e-3 && dispMode < 1.5 + 1e-3) {
      float strokePx = max(hatchLw, 1.0);
      float outerCov = circleEdgeCov;
      float innerCov = smoothstep(-0.75, 0.75, strokePx / dr - circleDistIn);
      circleEdgeCov = min(outerCov, innerCov);
    }
    if (circleEdgeCov < 0.02) {
      discard;
    }
  }
  float arcEdgeCov = 1.0;
  if (vKind > 8.5 && vKind < 9.5) {
    float radius = max(vGeomAux.r, 1e-6);
    float halfW = max(vGeomAux.g, 1e-6);
    float startAng = vGeomAux.b;
    float sweepAng = vGeomAux.a;
    float Rbox = radius + halfW;
    float rr = length(vLocal);
    float rMm = rr * Rbox;
    float radialDist = abs(rMm - radius) - halfW;
    float dr = max(fwidth(rMm), 1e-6);
    arcEdgeCov = 1.0 - smoothstep(-0.75, 0.75, radialDist / dr);
    const float kTwoPi = 6.28318530718;
    float ang = atan(vLocal.y, vLocal.x);
    float t = mod(ang - startAng, kTwoPi);
    if (t < 0.0) {
      t += kTwoPi;
    }
    float absSweep = abs(sweepAng);
    float fullRing = step(kTwoPi - 1e-3, absSweep);
    float inSweep = fullRing;
    if (fullRing < 0.5) {
      if (sweepAng >= 0.0) {
        inSweep = step(t, absSweep + 1e-3);
      } else {
        inSweep = step(kTwoPi - absSweep - 1e-3, t);
      }
    }
    if (inSweep < 0.5) {
      discard;
    }
    if (arcEdgeCov < 0.02) {
      discard;
    }
  }
  if (vKind > 2.5 && vKind < 3.65) {
    if (vKind > 3.55) {
      fragColor = vec4(layerRgb, 1.0);
    } else if (vKind > 3.45) {
      float cov = texture(uAtlas, vLocal).a;
      float w = max(fwidth(cov), 1e-3);
      float mask = 1.0 - smoothstep(0.35 - w, 0.55 + w, cov);
      if (mask < 0.02) {
        discard;
      }
      fragColor = vec4(layerRgb, mask);
    } else {
      float cov = texture(uAtlas, vLocal).a;
      if (tipLabelDispMode > 0.5 && tipLabelDispMode < 1.5) {
        float w = max(fwidth(cov), 1e-3);
        float outer = smoothstep(0.20 - w, 0.35 + w, cov);
        float inner = smoothstep(0.55 - w, 0.70 + w, cov);
        float ring = outer * (1.0 - inner);
        if (ring < 0.02) {
          discard;
        }
        fragColor = vec4(layerRgb, ring);
      } else {
        float w = max(fwidth(cov), 1e-3);
        cov = smoothstep(0.5 - w, 0.5 + w, cov);
        if (cov < 0.02) {
          discard;
        }
        fragColor = vec4(layerRgb, cov);
      }
    }
  } else if (vKind > 8.5 && vKind < 9.5) {
    fragColor = vec4(layerRgb, arcEdgeCov);
  } else if (vKind > 5.5 && vKind < 6.5) {
    float dist = length(vec2(max(abs(vLocal.x) - vGeomAux.x, 0.0), vLocal.y));
    float pixel = max(length(vec2(dFdx(vLocal.y), dFdy(vLocal.y))), 1e-7);
    float cov = clamp((vGeomAux.y - dist) / pixel + 0.5, 0.0, 1.0);
    cov = min(cov, 2.0 * vGeomAux.y / pixel);
    if (cov < 0.02) discard;
    fragColor = vec4(layerRgb, cov);
  } else if (vKind > 4.5 && vKind < 5.5) {
    if (hasLayerFillStyle > 0.5 && dispMode > 0.5 - 1e-3 && dispMode < 1.5 + 1e-3) {
      float strokePx = max(hatchLw, 1.0);
      if (lineRibbonOuterDistPx(vLocal) > strokePx) {
        discard;
      }
    }
    fragColor = vec4(layerRgb, circleEdgeCov);
  } else {
    float alpha = circleEdgeCov;
    if (hasLayerFillStyle > 0.5 && vKind < 0.5 + 1e-3
        && dispMode > 0.5 - 1e-3 && dispMode < 1.5 + 1e-3) {
      float strokePx = max(hatchLw, 1.0);
      float edgePx = triEdgeDistPx(vLocal);
      alpha = smoothstep(strokePx + 0.75, strokePx - 0.75, edgePx);
      if (alpha < 0.02) {
        discard;
      }
    }
    fragColor = vec4(layerRgb, alpha);
  }
  bool isFillGeom = (vKind < 0.5)
      || (vKind > 0.5 && vKind < 1.5)
      || (vKind > 4.5 && vKind < 5.5);
  if (hasLayerFillStyle > 0.5 && fillPat > 0.5 && isFillGeom
      && (dispMode < 0.5 + 1e-3 || dispMode > 1.5 - 1e-3)) {
    vec2 fp = gl_FragCoord.xy;
    // hatchLw / hatchSp are screen pixels (Display Mode dialog), not document mm
    float lwPx = max(hatchLw, 0.5);
    float spPx = max(hatchSp, 1.0);
    float onLine = 0.0;
    if (fillPat < 1.5) {
      onLine = hatchLineMask(fp, hatchAng, lwPx, spPx);
    } else {
      onLine = max(
        hatchLineMask(fp, hatchAng, lwPx, spPx),
        hatchLineMask(fp, hatchAng + 90.0, lwPx, spPx));
    }
    if (onLine < 0.5) {
      discard;
    }
  }
}
`
