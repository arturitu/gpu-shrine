import * as THREE from 'three';

const VERSION = '19';
const ASSETS = {
  albedo: `assets/albedo.jpg?v=${VERSION}`,
  blink: `assets/blink.jpg?v=${VERSION}`,
  lookdown: `assets/lookdown.jpg?v=${VERSION}`,
  overload: `assets/overload.jpg?v=${VERSION}`,
  depth: `assets/depth.jpg?v=${VERSION}`,
  normals: `assets/normals.jpg?v=${VERSION}`,
  mask: `assets/mask.jpg?v=${VERSION}`,
};

const isMobile = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
const MESH_RES = isMobile ? 260 : 340;
const DEPTH_SCALE = 0.44;
const IDLE_AUTO_DELAY = 3.5;
const LOOP_DURATION = 15.0;
const LOOP_FRAMES = 900;

// --- State ---
const state = {
  load: 0.0,
  targetLoad: 0.0,
  flowTime: 0.0,   // Monotonic integrated time for water (NEVER reverses direction!)
  smokeTime: 0.0,  // Monotonic integrated time for smoke & rain (NEVER reverses!)
  kwh: 0.0,
  glitch: 0.0,
  holdingCompute: false,
  targetYaw: 0,
  targetPitch: 0,
  yaw: 0,
  pitch: 0,
  zoom: 1.0,
  targetZoom: 1.0,
  baseCamZ: 3.38,
  gyroYaw: 0,
  gyroPitch: 0,
  lastInteraction: -10,
  autoMode: false,
  autoPhase: 0,
  autoSnapFired: false,

  // Discrete zero-fade facial expression controller
  gazeState: 0,
  wantGazeToggle: false,
  blinkActive: false,
  blinkTimer: 0,
  blinkDuration: 0.125,
  nextBlinkAt: 2.0,
  doubleBlink: false,
  pendingSecondBlink: false,
  overloadSnapTimer: 0,
  activeFaceIndex: 0,
};

// --- DOM ---
const canvas = document.getElementById('canvas');
const loaderEl = document.getElementById('loader');
const captureFrame = document.getElementById('capture-frame');
const hudBottom = document.getElementById('hud-bottom');
const btnCompute = document.getElementById('btn-compute');
const tierLabel = document.getElementById('tier-label');
const burnReadout = document.getElementById('burn-readout');
const loopCounter = document.getElementById('loop-counter');
const heatDot = document.getElementById('heat-dot');

// --- Renderer & Scene ---
const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: true,
  powerPreference: 'high-performance',
});
renderer.setClearColor(0x050608, 1);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 20);
camera.position.set(0, 0, state.baseCamZ);

const renderTarget = new THREE.WebGLRenderTarget(1024, 1024, {
  minFilter: THREE.LinearFilter,
  magFilter: THREE.LinearFilter,
  format: THREE.RGBAFormat,
  depthBuffer: true,
});

const postScene = new THREE.Scene();
const postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

const postUniforms = {
  tDiffuse: { value: renderTarget.texture },
  uTime: { value: 0 },
  uGlitch: { value: 0.0 },
};

const postMaterial = new THREE.ShaderMaterial({
  uniforms: postUniforms,
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    precision highp float;
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uGlitch;
    varying vec2 vUv;

    float hash11(float p) {
      return fract(sin(p * 127.1) * 43758.5453123);
    }

    void main() {
      vec2 uv = vUv;

      if (uGlitch > 0.01) {
        float row = floor(uv.y * 34.0);
        float rnd = hash11(row + floor(uTime * 30.0));
        if (rnd > 0.74) {
          uv.x += (rnd - 0.87) * 0.10 * uGlitch;
        }
      }

      vec3 col = texture2D(tDiffuse, uv).rgb;

      if (uGlitch > 0.02) {
        float ca = 0.0035 * uGlitch;
        col.r = texture2D(tDiffuse, uv + vec2(ca, 0.0)).r;
        col.b = texture2D(tDiffuse, uv - vec2(ca, 0.0)).b;
      }

      vec2 vig = uv - 0.5;
      col *= 1.0 - dot(vig, vig) * 0.22;

      gl_FragColor = vec4(col, 1.0);
    }
  `,
});

postScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), postMaterial));

// --- Helpers ---
function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

function getGridPixels(img, size) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, size, size);
  return ctx.getImageData(0, 0, size, size).data;
}

// Prepare depth while removing static baked smoke from images
function prepareDepth(depthRGBA, albedoRGBA, maskRGBA, size) {
  const raw = new Float32Array(size * size);
  const visible = new Uint8Array(size * size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const d = depthRGBA[i * 4] / 255.0;
      const r = albedoRGBA[i * 4] / 255.0;
      const g = albedoRGBA[i * 4 + 1] / 255.0;
      const b = albedoRGBA[i * 4 + 2] / 255.0;
      const lum = r * 0.299 + g * 0.587 + b * 0.114;
      const mG = maskRGBA[i * 4 + 1] / 255.0;

      const isBakedSmoke = y < size * 0.54 && mG > 0.12 && d < 0.12;
      raw[i] = isBakedSmoke ? 0.0 : d;

      if (!isBakedSmoke && (d > 0.025 || lum > 0.055)) {
        visible[i] = 1;
      }
    }
  }

  const filled = new Float32Array(raw);
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const idx = y * size + x;
      if (visible[idx] && raw[idx] < 0.04) {
        let best = 0;
        for (let dy = -2; dy <= 2; dy++) {
          const ny = Math.max(0, Math.min(size - 1, y + dy));
          for (let dx = -2; dx <= 2; dx++) {
            const nx = Math.max(0, Math.min(size - 1, x + dx));
            const dn = raw[ny * size + nx];
            if (dn > best) best = dn;
          }
        }
        filled[idx] = best > 0.04 ? best : 0.30;
      }
    }
  }

  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cIdx = y * size + x;
      const d0 = filled[cIdx];
      if (!visible[cIdx]) {
        out[cIdx] = 0;
        continue;
      }
      let sum = 0;
      let wSum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = Math.max(0, Math.min(size - 1, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const nx = Math.max(0, Math.min(size - 1, x + dx));
          const nIdx = ny * size + nx;
          if (!visible[nIdx]) continue;
          const dn = filled[nIdx];
          const diff = Math.abs(dn - d0);
          const w = Math.exp(-(diff * diff) * 110.0);
          sum += dn * w;
          wSum += w;
        }
      }
      out[cIdx] = wSum > 0 ? sum / wSum : d0;
    }
  }
  return { depth: out, visible };
}

// --- Diorama Builder ---
let meshUniforms = null;
let smokeUniforms = null;
let dropUniforms = null;
let splashUniforms = null;
let mistUniforms = null;
let emberUniforms = null;
let rainUniforms = null;
const dioramaGroup = new THREE.Group();
scene.add(dioramaGroup);

async function buildDiorama() {
  const [albedoImg, blinkImg, lookdownImg, overloadImg, depthImg, normalImg, maskImg] =
    await Promise.all([
      loadImage(ASSETS.albedo),
      loadImage(ASSETS.blink),
      loadImage(ASSETS.lookdown),
      loadImage(ASSETS.overload),
      loadImage(ASSETS.depth),
      loadImage(ASSETS.normals),
      loadImage(ASSETS.mask),
    ]);

  const makeTex = (img) => {
    const tex = new THREE.Texture(img);
    tex.needsUpdate = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = true;
    return tex;
  };

  const albedoTex = makeTex(albedoImg);
  const blinkTex = makeTex(blinkImg);
  const lookdownTex = makeTex(lookdownImg);
  const overloadTex = makeTex(overloadImg);
  const depthTex = makeTex(depthImg);
  const normalTex = makeTex(normalImg);
  const maskTex = makeTex(maskImg);

  const depthRGBA = getGridPixels(depthImg, MESH_RES);
  const maskRGBA = getGridPixels(maskImg, MESH_RES);
  const albedoRGBA = getGridPixels(albedoImg, MESH_RES);

  const { depth, visible } = prepareDepth(depthRGBA, albedoRGBA, maskRGBA, MESH_RES);

  const vertexCount = MESH_RES * MESH_RES;
  const positions = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const masks = new Float32Array(vertexCount * 3);
  const steepness = new Float32Array(vertexCount);

  for (let y = 0; y < MESH_RES; y++) {
    for (let x = 0; x < MESH_RES; x++) {
      const idx = y * MESH_RES + x;
      const u = x / (MESH_RES - 1);
      const v = 1.0 - y / (MESH_RES - 1);
      const d = depth[idx];

      positions[idx * 3] = (u - 0.5) * 1.94;
      positions[idx * 3 + 1] = (v - 0.5) * 1.94;
      positions[idx * 3 + 2] = (d - 0.45) * DEPTH_SCALE;

      uvs[idx * 2] = u;
      uvs[idx * 2 + 1] = v;

      masks[idx * 3] = maskRGBA[idx * 4] / 255.0;
      masks[idx * 3 + 1] = maskRGBA[idx * 4 + 1] / 255.0;
      masks[idx * 3 + 2] = maskRGBA[idx * 4 + 2] / 255.0;

      const dR = x < MESH_RES - 1 ? depth[idx + 1] : d;
      const dL = x > 0 ? depth[idx - 1] : d;
      const dD = y < MESH_RES - 1 ? depth[idx + MESH_RES] : d;
      const dU = y > 0 ? depth[idx - MESH_RES] : d;
      steepness[idx] = Math.min(1.0, (Math.abs(d - dR) + Math.abs(d - dL) + Math.abs(d - dD) + Math.abs(d - dU)) * 2.4);
    }
  }

  const indices = [];
  for (let y = 0; y < MESH_RES - 1; y++) {
    for (let x = 0; x < MESH_RES - 1; x++) {
      const a = y * MESH_RES + x;
      const b = a + 1;
      const c = a + MESH_RES;
      const dIdx = c + 1;

      if (visible[a] && visible[b] && visible[c]) indices.push(a, c, b);
      if (visible[b] && visible[c] && visible[dIdx]) indices.push(b, c, dIdx);
    }
  }

  const meshGeo = new THREE.BufferGeometry();
  meshGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  meshGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  meshGeo.setAttribute('aMask', new THREE.BufferAttribute(masks, 3));
  meshGeo.setAttribute('aSteep', new THREE.BufferAttribute(steepness, 1));
  meshGeo.setIndex(indices);

  meshUniforms = {
    tAlbedo: { value: albedoTex },
    tBlink: { value: blinkTex },
    tLookDown: { value: lookdownTex },
    tOverload: { value: overloadTex },
    tDepth: { value: depthTex },
    tNormals: { value: normalTex },
    tMask: { value: maskTex },
    uTime: { value: 0 },
    uFlowTime: { value: 0 },
    uLoad: { value: 0 },
    uFaceIndex: { value: 0 },
  };

  const meshMat = new THREE.ShaderMaterial({
    uniforms: meshUniforms,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec3 aMask;
      attribute float aSteep;
      uniform float uTime;
      uniform float uFlowTime;
      uniform float uLoad;

      varying vec2 vUv;
      varying float vSteep;

      void main() {
        vec3 pos = position;

        float isWind = smoothstep(0.35, 0.7, aMask.g);
        float isLiquid = smoothstep(0.35, 0.7, aMask.b);

        // Physical 3D waterfall shape deformation (undulation, tumbling swells & volume bulge)
        if (isLiquid > 0.05) {
          float isWaterfall = smoothstep(0.33, 0.40, uv.y);
          // Anchor smoothly to 0 at the mouth/eyelids (uv.y > 0.62) & pool surface (uv.y < 0.35)
          float anchor = smoothstep(0.34, 0.43, uv.y) * (1.0 - smoothstep(0.56, 0.66, uv.y));
          float wf = isWaterfall * isLiquid;

          // Tumbling forward 3D water swells rolling downward (subtle, halved amplitude)
          float swell = sin(uv.y * 32.0 + uFlowTime * 4.8 + uv.x * 16.0);
          float ripple = cos(uv.y * 62.0 + uFlowTime * 7.5 - uv.x * 24.0);
          pos.z += (swell * (0.007 + uLoad * 0.006) + ripple * 0.0025) * wf * (0.35 + 0.65 * anchor);

          // Organic lateral swaying / curtain undulation (halved amplitude)
          float sway = sin(uv.y * 24.0 + uFlowTime * 3.8) * (0.0055 + uLoad * 0.0045)
                     + cos(uv.y * 44.0 + uFlowTime * 6.0 + uv.x * 12.0) * 0.002;
          pos.x += sway * wf * anchor;

          // Pool surface waves
          float poolDist = length(uv - vec2(0.45, 0.30));
          pos.y += sin(poolDist * 95.0 - uFlowTime * 4.5) * (0.003 + uLoad * 0.003) * (1.0 - isWaterfall) * isLiquid;
        }

        // Gentle breeze sway on dangling roots & cables under the island
        if (isWind > 0.05) {
          float isRoots = 1.0 - smoothstep(0.42, 0.50, uv.y);
          pos.x += sin(uTime * 2.1 + pos.x * 6.0) * 0.012 * isRoots * isWind;
          pos.z += cos(uTime * 1.7 + pos.x * 5.0) * 0.007 * isRoots * isWind;
        }

        vUv = uv;
        vSteep = aSteep;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;

      uniform sampler2D tAlbedo;
      uniform sampler2D tBlink;
      uniform sampler2D tLookDown;
      uniform sampler2D tOverload;
      uniform sampler2D tDepth;
      uniform sampler2D tNormals;
      uniform sampler2D tMask;
      uniform float uTime;
      uniform float uFlowTime;
      uniform float uLoad;
      uniform int uFaceIndex;

      varying vec2 vUv;
      varying float vSteep;

      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }

      float vnoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        float a = hash21(i);
        float b = hash21(i + vec2(1.0, 0.0));
        float c = hash21(i + vec2(0.0, 1.0));
        float d = hash21(i + vec2(1.0, 1.0));
        return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
      }

      float fbm(vec2 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 3; i++) {
          v += a * vnoise(p);
          p *= 2.05;
          a *= 0.5;
        }
        return v;
      }

      vec3 sampleScene(vec2 uv) {
        if (uFaceIndex == 1) return texture2D(tLookDown, uv).rgb;
        if (uFaceIndex == 2) return texture2D(tBlink, uv).rgb;
        if (uFaceIndex == 3) return texture2D(tOverload, uv).rgb;
        return texture2D(tAlbedo, uv).rgb;
      }

      void main() {
        vec3 m = texture2D(tMask, vUv).rgb;
        float dVal = texture2D(tDepth, vUv).r;

        // Cleanly suppress any remaining halo of static baked smoke around chimneys
        float bakedSmokeFade = smoothstep(0.15, 0.55, m.g) * smoothstep(0.46, 0.52, vUv.y) * (1.0 - smoothstep(0.04, 0.14, dVal));
        if (bakedSmokeFade > 0.85) discard;

        float isHeat = smoothstep(0.32, 0.68, m.r) * (1.0 - smoothstep(0.3, 0.6, m.b));
        float isLiquid = smoothstep(0.32, 0.68, m.b);
        float isWaterfall = smoothstep(0.33, 0.385, vUv.y);

        // Keep original painted texture 100% crisp & seamless (NO UV-sliding cuts!)
        vec3 baseCol = sampleScene(vUv);
        vec3 col = baseCol;

        col = mix(col, vec3(0.0196, 0.0235, 0.0314), bakedSmokeFade);
        col *= 1.0 - smoothstep(0.45, 1.0, vSteep) * 0.30;

        // --- HIGH-DYNAMISM MONOTONIC FLOW-MAP WATER & POOL (SEAMLESS & REALISTIC SPEED) ---
        if (isLiquid > 0.02) {
          float waterLum = dot(baseCol, vec3(0.299, 0.587, 0.114));
          float ft = uFlowTime;

          if (isWaterfall > 0.05) {
            // Bold dual-phase ping-pong UV advection across the full waterfalls (strictly monotonic ft!)
            float pA = fract(ft * 1.15);
            float pB = fract(ft * 1.15 + 0.5);
            float blend = abs(2.0 * pA - 1.0);

            float flowDist = 0.036 + uLoad * 0.018;
            float turbAmp = 0.0028 + uLoad * 0.0024;
            float swayA = (vnoise(vec2(vUv.x * 46.0, vUv.y * 18.0 + ft * 3.0)) - 0.5) * turbAmp;
            float swayB = (vnoise(vec2(vUv.x * 46.0 + 7.1, vUv.y * 18.0 + ft * 3.0)) - 0.5) * turbAmp;

            vec2 uvA = vUv + vec2(swayA, pA * flowDist);
            vec2 uvB = vUv + vec2(swayB, pB * flowDist);

            vec3 wA = texture2D(tMask, uvA).b > 0.35 ? sampleScene(uvA) : baseCol;
            vec3 wB = texture2D(tMask, uvB).b > 0.35 ? sampleScene(uvB) : baseCol;
            vec3 advected = mix(wA, wB, blend);

            // Domain-warped downward-streaming water ribbons & crisp foam streaks
            float warp = (vnoise(vec2(vUv.x * 36.0, vUv.y * 14.0 + ft * 3.2)) - 0.5) * 1.2;
            float n1 = fbm(vec2(vUv.x * 64.0 + warp, vUv.y * 10.0 + ft * 4.8));
            float n2 = fbm(vec2(vUv.x * 118.0 - warp * 0.8 + 3.1, vUv.y * 18.0 + ft * 7.5));
            float n3 = vnoise(vec2(vUv.x * 165.0 + 7.4, vUv.y * 28.0 + ft * 10.2));

            float flowVal = n1 * 0.55 + n2 * 0.35 + n3 * 0.22;
            float troughShade = mix(0.84, 1.12, smoothstep(0.22, 0.78, flowVal));
            float foam = smoothstep(0.48 - uLoad * 0.12, 0.85, flowVal);
            float glint = pow(smoothstep(0.68, 0.96, n3), 2.5);
            float cling = 0.60 + 0.40 * smoothstep(0.20, 0.85, waterLum);

            vec3 waterfallCol = advected * troughShade
              + vec3(0.84, 0.98, 1.0) * foam * (0.24 + uLoad * 0.28) * cling
              + vec3(1.0) * glint * (0.30 + uLoad * 0.24);

            col = mix(col, waterfallCol, isLiquid * isWaterfall);
          }

          if (isWaterfall < 0.95) {
            // Pool: outward radial flow-map advection + monotonic ripples + aerated splash foam
            vec2 cMain = vec2(0.45, 0.30);
            vec2 cLeft = vec2(0.37, 0.32);
            vec2 cRight = vec2(0.53, 0.31);

            vec2 dir = normalize((vUv - cMain) + vec2(0.0001));
            float pA = fract(ft * 0.58);
            float pB = fract(ft * 0.58 + 0.5);
            float blend = abs(2.0 * pA - 1.0);

            vec2 pUvA = vUv - dir * pA * 0.012;
            vec2 pUvB = vUv - dir * pB * 0.012;
            vec3 pColA = texture2D(tMask, pUvA).b > 0.35 ? sampleScene(pUvA) : baseCol;
            vec3 pColB = texture2D(tMask, pUvB).b > 0.35 ? sampleScene(pUvB) : baseCol;
            vec3 poolAdv = mix(pColA, pColB, blend);

            float dMain = length((vUv - cMain) * vec2(1.0, 1.55));
            float dLeft = length((vUv - cLeft) * vec2(1.0, 1.55));
            float dRight = length((vUv - cRight) * vec2(1.0, 1.55));

            float rMain = 0.5 + 0.5 * sin(dMain * 120.0 - ft * 5.8);
            float rLeft = 0.5 + 0.5 * sin(dLeft * 140.0 - ft * 5.2);
            float rRight = 0.5 + 0.5 * sin(dRight * 140.0 - ft * 5.4);
            float ripples = rMain * exp(-dMain * 6.4) + rLeft * exp(-dLeft * 9.0) + rRight * exp(-dRight * 9.0);

            float c1 = fbm(vec2(vUv.x * 42.0 + ft * 0.55, vUv.y * 50.0 - ft * 0.65));
            float c2 = fbm(vec2(vUv.x * 58.0 - ft * 0.42, vUv.y * 62.0 + ft * 0.48));
            float caustic = smoothstep(0.42, 0.82, c1 * 0.55 + c2 * 0.55);

            float poolContrast = mix(0.88, 1.12, clamp(ripples * 0.75 + caustic * 0.45, 0.0, 1.0));
            float foamRadius = mix(22.0, 13.5, uLoad);
            float foamNoise = 0.48 + 0.52 * fbm(vUv * 82.0 - vec2(0.0, ft * 3.6));
            float splashFoam = (exp(-dMain * foamRadius) + exp(-dLeft * (foamRadius + 7.0)) + exp(-dRight * (foamRadius + 7.0))) * foamNoise;

            vec3 poolCol = poolAdv * poolContrast
              + vec3(0.48, 0.96, 1.0) * (ripples * (0.26 + uLoad * 0.20) + caustic * 0.18)
              + vec3(0.94, 0.99, 1.0) * splashFoam * (0.38 + uLoad * 0.40);

            col = mix(col, poolCol, isLiquid * (1.0 - isWaterfall));
          }
        }

        // --- LIVING GPU FURNACE, BLINKING SERVER RACK LEDS & SMARTPHONES (RED MASK) ---
        if (isHeat > 0.02) {
          float isPhone = 1.0 - smoothstep(0.37, 0.44, vUv.y);
          float rightRack = step(0.615, vUv.x) * step(vUv.x, 0.74) * step(0.45, vUv.y) * step(vUv.y, 0.84);
          float leftRack = step(0.39, vUv.x) * step(vUv.x, 0.445) * step(0.52, vUv.y) * step(vUv.y, 0.76);
          float isServerLed = clamp(rightRack + leftRack, 0.0, 1.0) * (1.0 - isPhone);
          float isFurnace = (1.0 - isPhone) * (1.0 - isServerLed);

          float phoneFlicker = 0.5 + 0.5 * sin(uTime * 5.0 + vUv.x * 41.0 + vUv.y * 33.0);
          vec3 phoneGlow = vec3(0.65, 0.97, 1.0) * (0.25 + phoneFlicker * 0.30 + uLoad * 0.40);

          float gpuPulse = 0.5 + 0.5 * sin(uTime * 4.2 + vUv.y * 24.0);
          vec3 gpuGlow = vec3(1.0, 0.38, 0.08) * (0.14 + gpuPulse * 0.16 + uLoad * 0.40);

          vec2 ledCell = floor(vUv * 260.0);
          float ledId = hash21(ledCell);
          float blinkHz = 2.2 + ledId * 5.0 + uLoad * 10.0;
          float tick = floor(uFlowTime * blinkHz * 0.8 + ledId * 37.0);
          float rndState = hash21(ledCell + vec2(tick * 0.13, tick * 0.29));
          float duty = mix(0.45, 0.80, uLoad);
          float ledOn = step(1.0 - duty, rndState);

          vec3 ledColor = ledId < 0.72
            ? vec3(0.20, 1.0, 0.52)
            : (ledId < 0.90 ? vec3(0.35, 0.95, 1.0) : vec3(1.0, 0.48, 0.14));
          if (uLoad > 0.45 && rndState > 0.84) {
            ledColor = vec3(1.0, 0.36, 0.10);
          }

          col = mix(col, col * 0.35, isServerLed * isHeat * (1.0 - ledOn));
          vec3 ledGlow = ledColor * ledOn * (0.95 + uLoad * 0.85);

          col += (phoneGlow * isPhone + gpuGlow * isFurnace + ledGlow * isServerLed) * isHeat;
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  dioramaGroup.add(new THREE.Mesh(meshGeo, meshMat));

  buildVolumetricSmoke();
  buildFallingDrops();
  buildWaterSplashes();
  buildWaterMist();
  buildEmbers();
  buildRain(depth, visible, MESH_RES);
  resize();
  loaderEl.classList.add('hidden');
}

// --- Realistic Volumetric 3D Smoke (Plain Quad Batch, highp precision match for Android!) ---
function buildVolumetricSmoke() {
  const count = isMobile ? 90 : 120;

  const positions = new Float32Array(count * 4 * 3);
  const corners = new Float32Array(count * 4 * 2);
  const uvs = new Float32Array(count * 4 * 2);
  const meta = new Float32Array(count * 4 * 4);
  const indices = new Uint16Array(count * 6);

  const emitters = [
    // Chimneys (left stacks, left chiller fans, right stacks)
    { x: -0.44, y:  0.07, z:  0.06, spread: 0.040, type: 0.0 },
    { x: -0.54, y: -0.04, z:  0.08, spread: 0.050, type: 0.0 },
    { x:  0.56, y:  0.05, z:  0.06, spread: 0.040, type: 0.0 },
    // Giant GPU head vents & cracked burning skull
    { x:  0.10, y:  0.70, z:  0.08, spread: 0.075, type: 1.0 },
    { x:  0.09, y:  0.56, z:  0.10, spread: 0.055, type: 1.0 },
    { x:  0.30, y:  0.48, z:  0.06, spread: 0.055, type: 1.0 },
  ];

  const quadCorners = [
    [-0.5, -0.5],
    [ 0.5, -0.5],
    [-0.5,  0.5],
    [ 0.5,  0.5],
  ];
  const quadUvs = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ];

  for (let i = 0; i < count; i++) {
    const e = emitters[i % emitters.length];
    const ox = e.x + (Math.random() - 0.5) * e.spread;
    const oy = e.y + (Math.random() - 0.5) * 0.025;
    const oz = e.z + (Math.random() - 0.5) * 0.03;

    const phase = Math.random();
    const speed = 0.65 + Math.random() * 0.55;
    const type = e.type;
    const seed = Math.random() * 6.2831;

    const vBase = i * 4;
    for (let c = 0; c < 4; c++) {
      const vi = vBase + c;
      positions[vi * 3] = ox;
      positions[vi * 3 + 1] = oy;
      positions[vi * 3 + 2] = oz;

      corners[vi * 2] = quadCorners[c][0];
      corners[vi * 2 + 1] = quadCorners[c][1];

      uvs[vi * 2] = quadUvs[c][0];
      uvs[vi * 2 + 1] = quadUvs[c][1];

      meta[vi * 4] = phase;
      meta[vi * 4 + 1] = speed;
      meta[vi * 4 + 2] = type;
      meta[vi * 4 + 3] = seed;
    }

    const iBase = i * 6;
    indices[iBase] = vBase;
    indices[iBase + 1] = vBase + 1;
    indices[iBase + 2] = vBase + 2;
    indices[iBase + 3] = vBase + 1;
    indices[iBase + 4] = vBase + 3;
    indices[iBase + 5] = vBase + 2;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aCorner', new THREE.BufferAttribute(corners, 2));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setAttribute('aMeta', new THREE.BufferAttribute(meta, 4));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));

  smokeUniforms = {
    uSmokeTime: { value: 0 },
    uLoad: { value: 0 },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms: smokeUniforms,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.NormalBlending,
    vertexShader: /* glsl */ `
      attribute vec2 aCorner;
      attribute vec4 aMeta;
      uniform float uSmokeTime;
      uniform float uLoad;

      varying vec2 vUv;
      varying float vLife;
      varying float vType;
      varying float vAngle;
      varying float vSeed;

      void main() {
        float phase = aMeta.x;
        float speed = aMeta.y;
        float isHead = aMeta.z;
        float seed = aMeta.w;

        // Monotonic upward rise (NEVER reverses when cooling down!)
        float life = fract(phase + uSmokeTime * 0.17 * speed);

        vec3 center = position;
        float riseH = (isHead > 0.5 ? 0.32 : 0.42) * (1.0 + uLoad * 0.65);
        center.y += life * riseH;

        // Narrower organic plume fanning out gently like painted miniature steam
        float drift = (0.045 + uLoad * 0.045) * life * life;
        center.x += drift + sin(uSmokeTime * 1.05 + seed + life * 3.6) * (0.014 + life * 0.032);
        center.z += cos(uSmokeTime * 0.85 + seed * 1.3 + life * 2.8) * (0.010 + life * 0.020);

        float quadSize = (0.075 + life * 0.22) * (0.88 + uLoad * 0.48);

        vec4 mvCenter = modelViewMatrix * vec4(center, 1.0);
        mvCenter.xy += aCorner * quadSize;
        gl_Position = projectionMatrix * mvCenter;

        vUv = uv;
        vLife = life;
        vType = isHead;
        vAngle = seed + life * (seed > 3.14 ? 0.85 : -0.85);
        vSeed = seed;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform float uLoad;
      varying vec2 vUv;
      varying float vLife;
      varying float vType;
      varying float vAngle;
      varying float vSeed;

      float hash21(vec2 p) {
        p = fract(p * vec2(127.1, 311.7));
        p += dot(p, p + 34.5);
        return fract(p.x * p.y);
      }

      float vnoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
          mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }

      float fbm(vec2 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 4; i++) {
          v += a * vnoise(p);
          p *= 2.04;
          a *= 0.5;
        }
        return v;
      }

      void main() {
        vec2 c = vUv * 2.0 - 1.0;
        float r = length(c);
        if (r > 1.0) discard;

        float cs = cos(vAngle);
        float sn = sin(vAngle);
        vec2 rc = mat2(cs, -sn, sn, cs) * c;

        // Soft painterly billowing cloud volume with subtle 3D directional lighting
        float cloud = fbm(rc * 2.4 + vec2(vSeed, vSeed * 0.7));
        float detail = fbm(rc * 4.8 - vec2(vSeed * 0.5, vLife * 1.4));
        float radial = smoothstep(1.0, 0.12, r);
        float puff = smoothstep(0.16, 0.72, (cloud * 0.75 + detail * 0.35) * radial * 1.6);

        float envelope = smoothstep(0.0, 0.14, vLife) * (1.0 - smoothstep(0.45, 1.0, vLife));

        // Directional puff shading (warm rim on top-left, soft soot shadow on bottom-right)
        float lightGrad = clamp(0.5 + c.y * 0.45 - c.x * 0.25 + (detail - 0.5) * 0.35, 0.0, 1.0);

        // Warm dusty-taupe/beige industrial smoke matching the illustration palette
        vec3 chimneyShadow = vec3(0.24, 0.21, 0.19);
        vec3 chimneyLit    = vec3(0.66, 0.60, 0.54);
        vec3 chimneyCol = mix(chimneyShadow, chimneyLit, lightGrad) * mix(1.0, 0.62, vLife);

        // Cracked GPU head smoke: warm orange firelight glowing from underneath, cooling to warm soot above
        vec3 headFire = vec3(1.0, 0.46, 0.16);
        vec3 headSoot = mix(vec3(0.22, 0.19, 0.18), vec3(0.56, 0.50, 0.46), lightGrad);
        float underGlow = (1.0 - smoothstep(0.0, 0.58, vLife)) * clamp(0.65 - c.y * 0.5, 0.0, 1.0);
        vec3 headCol = mix(headSoot, headFire, underGlow * (0.45 + uLoad * 0.50));

        float density = vType > 0.5 ? (0.24 + uLoad * 0.44) : (0.34 + uLoad * 0.38);
        float alpha = clamp(puff * envelope * density, 0.0, 0.70);
        if (alpha < 0.01) discard;

        vec3 col = vType > 0.5 ? headCol : chimneyCol;
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });

  const smokeMesh = new THREE.Mesh(geo, mat);
  smokeMesh.frustumCulled = false;
  smokeMesh.renderOrder = 10;
  dioramaGroup.add(smokeMesh);
}

// --- Falling Water Droplets Rushing Down Under Gravity (Strictly Monotonic!) ---
function buildFallingDrops() {
  const count = isMobile ? 240 : 340;
  const startPos = new Float32Array(count * 3);
  const fallInfo = new Float32Array(count * 3);

  const streams = [
    { x: -0.05, yTop: 0.14, z: 0.08, h: 0.52, w: 0.062 },
    { x: -0.15, yTop: 0.27, z: 0.06, h: 0.36, w: 0.028 },
    { x:  0.07, yTop: 0.24, z: 0.06, h: 0.36, w: 0.028 },
    { x: -0.21, yTop: -0.07, z: 0.05, h: 0.27, w: 0.034 },
    { x:  0.06, yTop: -0.11, z: 0.05, h: 0.25, w: 0.034 },
  ];

  for (let i = 0; i < count; i++) {
    const s = streams[i % streams.length];
    startPos[i * 3] = s.x + (Math.random() - 0.5) * s.w;
    startPos[i * 3 + 1] = s.yTop;
    startPos[i * 3 + 2] = s.z + (Math.random() - 0.5) * 0.025;

    fallInfo[i * 3] = Math.random();
    fallInfo[i * 3 + 1] = 0.95 + Math.random() * 0.95;
    fallInfo[i * 3 + 2] = s.h;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(startPos, 3));
  geo.setAttribute('aFall', new THREE.BufferAttribute(fallInfo, 3));

  dropUniforms = {
    uFlowTime: { value: 0 },
    uLoad: { value: 0 },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms: dropUniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aFall;
      uniform float uFlowTime;
      uniform float uLoad;
      varying float vAlpha;

      void main() {
        float life = fract(aFall.x + uFlowTime * aFall.y * 1.05);
        vec3 p = position;
        p.y -= (life * 0.38 + life * life * 0.62) * aFall.z;
        p.x -= life * 0.02;

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (4.6 + uLoad * 2.6) * (3.2 / max(-mv.z, 0.5));
        vAlpha = sin(life * 3.14159) * (0.58 + uLoad * 0.38);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      varying float vAlpha;
      void main() {
        vec2 c = (gl_PointCoord - 0.5) * vec2(3.2, 1.15);
        float r2 = dot(c, c);
        if (r2 > 1.0) discard;
        gl_FragColor = vec4(0.88, 0.99, 1.0, exp(-2.2 * r2) * vAlpha);
      }
    `,
  });

  dioramaGroup.add(new THREE.Points(geo, mat));
}

// --- Realistic Parabolic Waterfall Splashes (Strictly Monotonic!) ---
function buildWaterSplashes() {
  const count = isMobile ? 220 : 320;
  const pos = new Float32Array(count * 3);
  const vel = new Float32Array(count * 3);
  const seeds = new Float32Array(count * 3);

  const sources = [
    { x: -0.09, y: -0.37, z: 0.07, spread: 0.08 },
    { x: -0.22, y: -0.34, z: 0.05, spread: 0.055 },
    { x:  0.06, y: -0.36, z: 0.06, spread: 0.055 },
    { x: -0.18, y: -0.08, z: 0.04, spread: 0.04 },
    { x:  0.09, y: -0.12, z: 0.04, spread: 0.04 },
  ];

  for (let i = 0; i < count; i++) {
    const src = sources[i % sources.length];
    pos[i * 3] = src.x + (Math.random() - 0.5) * src.spread;
    pos[i * 3 + 1] = src.y + (Math.random() - 0.5) * 0.02;
    pos[i * 3 + 2] = src.z + (Math.random() - 0.5) * 0.03;

    const angle = Math.random() * Math.PI * 2;
    const radial = 0.035 + Math.random() * 0.11;
    vel[i * 3] = Math.cos(angle) * radial;
    vel[i * 3 + 1] = 0.09 + Math.random() * 0.17;
    vel[i * 3 + 2] = Math.sin(angle) * radial;

    seeds[i * 3] = Math.random();
    seeds[i * 3 + 1] = 0.9 + Math.random() * 0.95;
    seeds[i * 3 + 2] = i < count * 0.45 ? 0.0 : Math.random() * 0.75;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aVel', new THREE.BufferAttribute(vel, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 3));

  splashUniforms = {
    uFlowTime: { value: 0 },
    uLoad: { value: 0 },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms: splashUniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aVel;
      attribute vec3 aSeed;
      uniform float uFlowTime;
      uniform float uLoad;
      varying float vAlpha;

      void main() {
        float active = smoothstep(aSeed.z - 0.1, aSeed.z + 0.25, uLoad + 0.08);
        float life = fract(aSeed.x + uFlowTime * aSeed.y * 1.05);
        vec3 p = position;
        float boost = 1.0 + uLoad * 0.65;
        p.x += aVel.x * life * boost;
        p.y += aVel.y * life * boost - 0.22 * life * life;
        p.z += aVel.z * life * boost;

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (4.8 + uLoad * 2.4) * (1.1 - life * 0.55) * (3.2 / max(-mv.z, 0.5));
        vAlpha = sin(life * 3.14159) * (0.55 + uLoad * 0.35) * active;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      varying float vAlpha;
      void main() {
        if (vAlpha < 0.01) discard;
        vec2 c = gl_PointCoord * 2.0 - 1.0;
        float r2 = dot(c, c);
        if (r2 > 1.0) discard;
        gl_FragColor = vec4(0.84, 0.99, 1.0, exp(-2.6 * r2) * vAlpha);
      }
    `,
  });

  dioramaGroup.add(new THREE.Points(geo, mat));
}

// --- Fine Misty Water Spray Rising Around the Pool Impacts ---
function buildWaterMist() {
  const count = isMobile ? 36 : 52;
  const pos = new Float32Array(count * 3);
  const meta = new Float32Array(count * 3);

  const sources = [
    { x: -0.09, y: -0.37, z: 0.08 },
    { x: -0.22, y: -0.34, z: 0.06 },
    { x:  0.06, y: -0.36, z: 0.07 },
  ];

  for (let i = 0; i < count; i++) {
    const s = sources[i % sources.length];
    pos[i * 3] = s.x + (Math.random() - 0.5) * 0.14;
    pos[i * 3 + 1] = s.y + (Math.random() - 0.5) * 0.03;
    pos[i * 3 + 2] = s.z + (Math.random() - 0.5) * 0.05;

    meta[i * 3] = Math.random();
    meta[i * 3 + 1] = 0.45 + Math.random() * 0.55;
    meta[i * 3 + 2] = Math.random() * 6.28;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aMeta', new THREE.BufferAttribute(meta, 3));

  mistUniforms = {
    uFlowTime: { value: 0 },
    uLoad: { value: 0 },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms: mistUniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aMeta;
      uniform float uFlowTime;
      uniform float uLoad;
      varying float vAlpha;

      void main() {
        float life = fract(aMeta.x + uFlowTime * aMeta.y * 0.38);
        vec3 p = position;
        p.y += life * (0.11 + uLoad * 0.10);
        p.x += sin(uFlowTime * 1.2 + aMeta.z) * 0.035 * life;

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (26.0 + uLoad * 16.0) * (0.7 + life * 0.8) * (3.2 / max(-mv.z, 0.5));
        vAlpha = sin(life * 3.14159) * (0.09 + uLoad * 0.14);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      varying float vAlpha;
      void main() {
        vec2 c = gl_PointCoord * 2.0 - 1.0;
        float r2 = dot(c, c);
        if (r2 > 1.0) discard;
        gl_FragColor = vec4(0.68, 0.96, 1.0, exp(-3.4 * r2) * vAlpha);
      }
    `,
  });

  dioramaGroup.add(new THREE.Points(geo, mat));
}

// --- Subtle GPU Embers Rising from the Cracked Skull ---
function buildEmbers() {
  const count = isMobile ? 55 : 85;
  const pos = new Float32Array(count * 3);
  const seeds = new Float32Array(count * 2);

  for (let i = 0; i < count; i++) {
    pos[i * 3] = 0.08 + (Math.random() - 0.5) * 0.28;
    pos[i * 3 + 1] = 0.42 + Math.random() * 0.28;
    pos[i * 3 + 2] = 0.02 + (Math.random() - 0.5) * 0.12;
    seeds[i * 2] = Math.random();
    seeds[i * 2 + 1] = 0.5 + Math.random() * 0.9;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 2));

  emberUniforms = {
    uSmokeTime: { value: 0 },
    uLoad: { value: 0 },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms: emberUniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec2 aSeed;
      uniform float uSmokeTime;
      uniform float uLoad;
      varying float vAlpha;

      void main() {
        float life = fract(aSeed.x + uSmokeTime * aSeed.y * 0.22);
        vec3 p = position;
        p.y += life * (0.32 + uLoad * 0.36);
        p.x += sin(uSmokeTime * 2.2 + aSeed.x * 28.0) * 0.045;

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (2.8 + uLoad * 1.4) * (3.2 / max(-mv.z, 0.5));
        vAlpha = sin(life * 3.14159) * (0.18 + uLoad * 0.72);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      varying float vAlpha;
      void main() {
        vec2 c = gl_PointCoord * 2.0 - 1.0;
        float r2 = dot(c, c);
        if (r2 > 1.0) discard;
        gl_FragColor = vec4(1.0, 0.50, 0.14, exp(-2.5 * r2) * vAlpha);
      }
    `,
  });

  dioramaGroup.add(new THREE.Points(geo, mat));
}

// --- Surface-Aware 3D Rain + Synchronized Impact Splashes & Ground Ripples ---
function buildRain(depth, visible, gridSize) {
  // Collect valid top/front diorama surface hit points (skip black void & underside hanging roots)
  // Bias toward lower ground/floor region (y 45%-80%) so floor splashes read clearly
  const validIndices = [];
  const groundStartY = Math.floor(gridSize * 0.45);
  const maxY = Math.floor(gridSize * 0.80);
  for (let y = 0; y < maxY; y++) {
    for (let x = 0; x < gridSize; x++) {
      const idx = y * gridSize + x;
      if (visible[idx] && depth[idx] > 0.06) {
        validIndices.push(idx);
        if (y >= groundStartY) {
          validIndices.push(idx);
        }
      }
    }
  }
  if (validIndices.length === 0) return;

  const count = isMobile ? 160 : 220;

  // Pick one real 3D impact point on the diorama per raindrop
  const hits = [];
  for (let i = 0; i < count; i++) {
    const idx = validIndices[Math.floor(Math.random() * validIndices.length)];
    const gx = idx % gridSize;
    const gy = Math.floor(idx / gridSize);
    const u = gx / (gridSize - 1);
    const v = 1.0 - gy / (gridSize - 1);
    const d = depth[idx];

    hits.push({
      x: (u - 0.5) * 1.94,
      y: (v - 0.5) * 1.94,
      z: (d - 0.45) * DEPTH_SCALE + 0.018,
      phase: Math.random(),
      speed: 0.78 + Math.random() * 0.55,
      fallH: 0.44 + Math.random() * 0.38, // Drop spawns right above the target surface & stops on hit!
      alphaSeed: 0.50 + Math.random() * 0.50,
    });
  }

  const quadCorners = [
    [-0.5, -0.5],
    [ 0.5, -0.5],
    [-0.5,  0.5],
    [ 0.5,  0.5],
  ];
  const quadUvs = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ];

  rainUniforms = {
    uRainTime: { value: 0 },
    uLoad: { value: 0 },
  };

  // Shared quad geometry for streaks and ground impact ripples
  const positions = new Float32Array(count * 4 * 3);
  const corners = new Float32Array(count * 4 * 2);
  const uvs = new Float32Array(count * 4 * 2);
  const meta = new Float32Array(count * 4 * 4); // x: phase, y: speed, z: fallH, w: alphaSeed
  const indices = new Uint16Array(count * 6);

  for (let i = 0; i < count; i++) {
    const h = hits[i];
    const vBase = i * 4;
    for (let c = 0; c < 4; c++) {
      const vi = vBase + c;
      positions[vi * 3] = h.x;
      positions[vi * 3 + 1] = h.y;
      positions[vi * 3 + 2] = h.z;

      corners[vi * 2] = quadCorners[c][0];
      corners[vi * 2 + 1] = quadCorners[c][1];
      uvs[vi * 2] = quadUvs[c][0];
      uvs[vi * 2 + 1] = quadUvs[c][1];

      meta[vi * 4] = h.phase;
      meta[vi * 4 + 1] = h.speed;
      meta[vi * 4 + 2] = h.fallH;
      meta[vi * 4 + 3] = h.alphaSeed;
    }

    const iBase = i * 6;
    indices[iBase] = vBase;
    indices[iBase + 1] = vBase + 1;
    indices[iBase + 2] = vBase + 2;
    indices[iBase + 3] = vBase + 1;
    indices[iBase + 4] = vBase + 3;
    indices[iBase + 5] = vBase + 2;
  }

  const sharedQuadGeo = new THREE.BufferGeometry();
  sharedQuadGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  sharedQuadGeo.setAttribute('aCorner', new THREE.BufferAttribute(corners, 2));
  sharedQuadGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  sharedQuadGeo.setAttribute('aMeta', new THREE.BufferAttribute(meta, 4));
  sharedQuadGeo.setIndex(new THREE.BufferAttribute(indices, 1));

  // 1) Falling raindrop streaks terminating cleanly on each surface impact point
  {
    const mat = new THREE.ShaderMaterial({
      uniforms: rainUniforms,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      vertexShader: /* glsl */ `
        attribute vec2 aCorner;
        attribute vec4 aMeta;
        uniform float uRainTime;
        uniform float uLoad;

        varying vec2 vUv;
        varying float vAlpha;

        void main() {
          float phase = aMeta.x;
          float speed = aMeta.y;
          float fallH = aMeta.z;
          float alphaSeed = aMeta.w;

          // 0.0 -> 0.74: falling down to exact impact point; 0.74 -> 1.0: splash phase (drop hidden)
          float cycle = fract(phase + uRainTime * 0.92 * speed);
          float fallT = clamp(cycle / 0.74, 0.0, 1.0);
          float inFall = step(cycle, 0.74);

          float remain = 1.0 - fallT;
          vec3 center = position;
          center.y += remain * fallH;
          center.x -= remain * fallH * 0.075; // Subtle wind slant matching smoke

          float streakLen = (0.048 + 0.024 * alphaSeed) * (1.0 + uLoad * 0.15);
          float width = 0.0058;
          vec2 local = vec2(aCorner.x * width, aCorner.y * streakLen);
          local.x += local.y * -0.075;

          vec4 mvCenter = modelViewMatrix * vec4(center, 1.0);
          mvCenter.xy += local;
          gl_Position = projectionMatrix * mvCenter;

          vUv = uv;
          float fade = smoothstep(0.0, 0.22, fallT) * (1.0 - smoothstep(0.88, 1.0, fallT));
          vAlpha = inFall * fade * alphaSeed * (0.40 + uLoad * 0.22);
        }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        varying vec2 vUv;
        varying float vAlpha;

        void main() {
          if (vAlpha < 0.005) discard;
          float horiz = 1.0 - abs(vUv.x * 2.0 - 1.0);
          horiz = pow(max(horiz, 0.0), 1.8);
          float vert = smoothstep(1.0, 0.15, vUv.y) * smoothstep(0.0, 0.18, vUv.y);
          float a = horiz * vert * vAlpha;
          if (a < 0.005) discard;

          vec3 col = mix(vec3(0.62, 0.82, 0.94), vec3(0.90, 0.98, 1.0), 1.0 - vUv.y);
          gl_FragColor = vec4(col, a);
        }
      `,
    });

    const rainMesh = new THREE.Mesh(sharedQuadGeo, mat);
    rainMesh.frustumCulled = false;
    rainMesh.renderOrder = 12;
    dioramaGroup.add(rainMesh);
  }

  // 2) Synchronized surface impact splashes popping right where each drop hits the diorama
  {
    const dropsPerHit = 3;
    const splashCount = count * dropsPerHit;
    const pos = new Float32Array(splashCount * 3);
    const vel = new Float32Array(splashCount * 3);
    const sMeta = new Float32Array(splashCount * 3); // x: phase, y: speed, z: alphaSeed

    for (let i = 0; i < count; i++) {
      const h = hits[i];
      for (let k = 0; k < dropsPerHit; k++) {
        const si = i * dropsPerHit + k;
        pos[si * 3] = h.x;
        pos[si * 3 + 1] = h.y;
        pos[si * 3 + 2] = h.z;

        const angle = (k / dropsPerHit) * Math.PI * 2 + Math.random() * 1.4;
        const spread = 0.012 + Math.random() * 0.016;
        vel[si * 3] = Math.cos(angle) * spread;
        vel[si * 3 + 1] = 0.018 + Math.random() * 0.018;
        vel[si * 3 + 2] = Math.sin(angle) * spread * 0.5;

        sMeta[si * 3] = h.phase;
        sMeta[si * 3 + 1] = h.speed;
        sMeta[si * 3 + 2] = h.alphaSeed;
      }
    }

    const sGeo = new THREE.BufferGeometry();
    sGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    sGeo.setAttribute('aVel', new THREE.BufferAttribute(vel, 3));
    sGeo.setAttribute('aMeta', new THREE.BufferAttribute(sMeta, 3));

    const sMat = new THREE.ShaderMaterial({
      uniforms: rainUniforms,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: /* glsl */ `
        attribute vec3 aVel;
        attribute vec3 aMeta;
        uniform float uRainTime;
        uniform float uLoad;
        varying float vAlpha;

        void main() {
          float cycle = fract(aMeta.x + uRainTime * 0.92 * aMeta.y);
          float inSplash = step(0.74, cycle);
          float st = clamp((cycle - 0.74) / 0.26, 0.0, 1.0);

          vec3 p = position;
          p.x += aVel.x * st;
          p.y += aVel.y * st - 0.036 * st * st;
          p.z += aVel.z * st;

          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = (2.2 + uLoad * 0.8) * (1.0 - st * 0.45) * (3.2 / max(-mv.z, 0.5));
          vAlpha = inSplash * sin(st * 3.14159) * aMeta.z * (0.62 + uLoad * 0.25);
        }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        varying float vAlpha;
        void main() {
          if (vAlpha < 0.01) discard;
          vec2 c = gl_PointCoord * 2.0 - 1.0;
          float r2 = dot(c, c);
          if (r2 > 1.0) discard;
          gl_FragColor = vec4(0.84, 0.96, 1.0, exp(-2.5 * r2) * vAlpha);
        }
      `,
    });

    const splashPoints = new THREE.Points(sGeo, sMat);
    splashPoints.frustumCulled = false;
    splashPoints.renderOrder = 12;
    dioramaGroup.add(splashPoints);
  }

  // 3) Expanding ground splash ripple rings right at each impact point
  {
    const rMat = new THREE.ShaderMaterial({
      uniforms: rainUniforms,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      vertexShader: /* glsl */ `
        attribute vec2 aCorner;
        attribute vec4 aMeta;
        uniform float uRainTime;
        uniform float uLoad;

        varying vec2 vUv;
        varying float vAlpha;
        varying float vProgress;

        void main() {
          float phase = aMeta.x;
          float speed = aMeta.y;
          float alphaSeed = aMeta.w;

          float cycle = fract(phase + uRainTime * 0.92 * speed);
          float inSplash = step(0.74, cycle);
          float st = clamp((cycle - 0.74) / 0.26, 0.0, 1.0);

          float radius = (0.008 + st * 0.026) * (0.85 + alphaSeed * 0.35);
          vec2 local = vec2(aCorner.x * radius, aCorner.y * radius * 0.42);

          vec4 mvCenter = modelViewMatrix * vec4(position, 1.0);
          mvCenter.xy += local;
          gl_Position = projectionMatrix * mvCenter;

          vUv = uv;
          vProgress = st;
          vAlpha = inSplash * (1.0 - st) * smoothstep(0.0, 0.15, st) * alphaSeed * (0.48 + uLoad * 0.20);
        }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        varying vec2 vUv;
        varying float vAlpha;
        varying float vProgress;

        void main() {
          if (vAlpha < 0.005) discard;
          vec2 c = vUv * 2.0 - 1.0;
          float r = length(c);
          if (r > 1.0) discard;
          float ring = smoothstep(0.45, 0.78, r) * (1.0 - smoothstep(0.80, 1.0, r));
          float a = ring * vAlpha;
          if (a < 0.005) discard;
          gl_FragColor = vec4(0.82, 0.96, 1.0, a);
        }
      `,
    });

    const rippleMesh = new THREE.Mesh(sharedQuadGeo, rMat);
    rippleMesh.frustumCulled = false;
    rippleMesh.renderOrder = 12;
    dioramaGroup.add(rippleMesh);
  }
}

// --- Resize (Pure Native HD) ---
function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const dpr = Math.min(window.devicePixelRatio, 2);

  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();

  const fitAspect = Math.min(camera.aspect, 1.0);
  // Framed 1:1 composition: full diorama fits inside the 94vw square frame even at max yaw swing
  state.baseCamZ = 3.38 / Math.max(fitAspect, 0.45);

  renderTarget.setSize(Math.round(w * dpr), Math.round(h * dpr));
}

window.addEventListener('resize', resize);

// --- Touch, Pinch-to-Zoom & Mouse Controls ---
const activePointers = new Map();
let lastDragX = 0;
let lastDragY = 0;
let lastPinchDist = 0;
const MAX_YAW = THREE.MathUtils.degToRad(17.5);
const MAX_PITCH = THREE.MathUtils.degToRad(9.5);
const MIN_ZOOM = 0.78;
const MAX_ZOOM = 2.6;

function markInteraction(nowSec) {
  state.lastInteraction = nowSec;
  if (state.autoMode) {
    state.autoMode = false;
    hudBottom.classList.remove('auto-hidden');
    captureFrame.classList.add('hidden');
  }
}

function getPinchDistance() {
  const pts = Array.from(activePointers.values());
  if (pts.length < 2) return 0;
  return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
}

canvas.addEventListener('pointerdown', (e) => {
  markInteraction(clock.elapsedTime);
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  canvas.setPointerCapture(e.pointerId);

  if (activePointers.size === 1) {
    lastDragX = e.clientX;
    lastDragY = e.clientY;
  } else if (activePointers.size === 2) {
    lastPinchDist = getPinchDistance();
  }
});

canvas.addEventListener('pointermove', (e) => {
  if (!activePointers.has(e.pointerId)) return;
  markInteraction(clock.elapsedTime);
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (activePointers.size === 1) {
    const dx = (e.clientX - lastDragX) / window.innerWidth;
    const dy = (e.clientY - lastDragY) / window.innerHeight;
    lastDragX = e.clientX;
    lastDragY = e.clientY;

    state.targetYaw = THREE.MathUtils.clamp(state.targetYaw + dx * 0.85, -MAX_YAW, MAX_YAW);
    state.targetPitch = THREE.MathUtils.clamp(state.targetPitch + dy * 0.65, -MAX_PITCH, MAX_PITCH);
  } else if (activePointers.size === 2) {
    const dist = getPinchDistance();
    if (lastPinchDist > 0) {
      const factor = dist / lastPinchDist;
      state.targetZoom = THREE.MathUtils.clamp(state.targetZoom * factor, MIN_ZOOM, MAX_ZOOM);
    }
    lastPinchDist = dist;
  }
});

const removePointer = (e) => {
  activePointers.delete(e.pointerId);
  if (activePointers.size === 1) {
    const remaining = Array.from(activePointers.values())[0];
    lastDragX = remaining.x;
    lastDragY = remaining.y;
  }
  if (activePointers.size < 2) lastPinchDist = 0;
};
canvas.addEventListener('pointerup', removePointer);
canvas.addEventListener('pointercancel', removePointer);

canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    markInteraction(clock.elapsedTime);
    const delta = -Math.sign(e.deltaY) * 0.12;
    state.targetZoom = THREE.MathUtils.clamp(state.targetZoom + delta, MIN_ZOOM, MAX_ZOOM);
  },
  { passive: false }
);

window.addEventListener('deviceorientation', (e) => {
  if (e.gamma == null || e.beta == null) return;
  state.gyroYaw = THREE.MathUtils.clamp(THREE.MathUtils.degToRad(e.gamma * 0.18), -0.09, 0.09);
  state.gyroPitch = THREE.MathUtils.clamp(THREE.MathUtils.degToRad((e.beta - 45) * 0.14), -0.06, 0.06);
});

// --- Compute Action (+ FREE COMPUTE) ---
function fireOverloadSnap() {
  state.overloadSnapTimer = 0.24 + Math.random() * 0.12;
  state.glitch = 0.75;
}

btnCompute.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  markInteraction(clock.elapsedTime);
  state.holdingCompute = true;
  state.targetLoad = Math.min(1.0, state.targetLoad + 0.34);
  state.kwh += 22.0 + Math.random() * 18.0;
  if (state.targetLoad > 0.65) {
    fireOverloadSnap();
  }
});
window.addEventListener('pointerup', () => {
  state.holdingCompute = false;
});
window.addEventListener('pointercancel', () => {
  state.holdingCompute = false;
});

// --- Zero-Fade Snappy Facial Expression Controller ---
function updateExpressions(t, dt) {
  if (state.overloadSnapTimer > 0) {
    state.overloadSnapTimer -= dt;
    state.activeFaceIndex = 3;
    if (state.overloadSnapTimer <= 0) {
      state.glitch = Math.max(state.glitch, 0.4);
    }
    return;
  }

  if (!state.blinkActive && t >= state.nextBlinkAt) {
    state.blinkActive = true;
    state.blinkTimer = 0;
    state.blinkDuration = 0.125;
    state.wantGazeToggle = Math.random() < 0.55;
    state.doubleBlink = !state.wantGazeToggle && Math.random() < 0.25;
    state.pendingSecondBlink = state.doubleBlink;
  }

  if (state.blinkActive) {
    state.blinkTimer += dt;
    if (state.wantGazeToggle && state.blinkTimer >= state.blinkDuration * 0.5) {
      state.gazeState = state.gazeState === 0 ? 1 : 0;
      state.wantGazeToggle = false;
    }

    if (state.blinkTimer < state.blinkDuration) {
      state.activeFaceIndex = 2;
      return;
    } else if (state.pendingSecondBlink) {
      if (state.blinkTimer < state.blinkDuration + 0.09) {
        state.activeFaceIndex = state.gazeState;
        return;
      } else {
        state.pendingSecondBlink = false;
        state.blinkTimer = 0;
        state.activeFaceIndex = 2;
        return;
      }
    } else {
      state.blinkActive = false;
      state.nextBlinkAt = t + 2.3 + Math.random() * 2.8;
    }
  }

  state.activeFaceIndex = state.gazeState;
}

// --- Render Loop ---
const clock = new THREE.Clock();

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;

  const idleFor = t - state.lastInteraction;
  if (!state.autoMode && !state.holdingCompute && activePointers.size === 0 && idleFor > IDLE_AUTO_DELAY) {
    state.autoMode = true;
    state.autoPhase = 0;
    state.autoSnapFired = false;
    hudBottom.classList.add('auto-hidden');
    captureFrame.classList.remove('hidden');
  }

  let desiredYaw, desiredPitch, desiredZoom;

  if (state.autoMode) {
    state.autoPhase += dt;
    const cycle = (state.autoPhase % LOOP_DURATION) / LOOP_DURATION;
    const frameNum = Math.floor(cycle * LOOP_FRAMES) + 1;
    loopCounter.textContent = `F ${String(frameNum).padStart(3, '0')} / ${LOOP_FRAMES}`;
    loopCounter.classList.toggle('loop-mark', frameNum <= 10);

    desiredYaw = Math.sin(cycle * Math.PI * 2.0) * THREE.MathUtils.degToRad(17.0);
    desiredPitch = Math.sin(cycle * Math.PI * 4.0) * THREE.MathUtils.degToRad(7.5);
    desiredZoom = 1.0;

    let autoLoad = 0.0;
    if (cycle > 0.35 && cycle < 0.75) {
      autoLoad = THREE.MathUtils.smoothstep(cycle, 0.35, 0.62);
    } else if (cycle >= 0.75 && cycle < 0.92) {
      autoLoad = 1.0 - THREE.MathUtils.smoothstep(cycle, 0.75, 0.92);
    }
    state.targetLoad = autoLoad;

    if (cycle > 0.60 && cycle < 0.64 && !state.autoSnapFired) {
      state.autoSnapFired = true;
      fireOverloadSnap();
    } else if (cycle < 0.2) {
      state.autoSnapFired = false;
    }
  } else {
    if (state.holdingCompute) {
      state.targetLoad = Math.min(1.0, state.targetLoad + dt * 0.55);
      state.kwh += dt * 95.0;
    } else {
      state.targetLoad = Math.max(0.0, state.targetLoad - dt * 0.14);
    }

    const idleYaw = Math.sin(t * 0.42) * 0.04;
    const idlePitch = Math.cos(t * 0.31) * 0.02;

    if (activePointers.size === 0) {
      state.targetYaw *= Math.pow(0.96, dt * 60);
      state.targetPitch *= Math.pow(0.96, dt * 60);
    }

    desiredYaw = THREE.MathUtils.clamp(state.targetYaw + idleYaw + state.gyroYaw, -MAX_YAW, MAX_YAW);
    desiredPitch = THREE.MathUtils.clamp(state.targetPitch + idlePitch + state.gyroPitch, -MAX_PITCH, MAX_PITCH);
    desiredZoom = state.targetZoom;
  }

  state.load += (state.targetLoad - state.load) * Math.min(1.0, dt * 3.5);
  state.glitch = Math.max(0.0, state.glitch - dt * 4.5);
  state.kwh += dt * (0.9 + state.load * 58.0);

  // Strictly monotonic integrated physics clocks (water 2x slower & physically heavy)
  state.flowTime += dt * (0.36 + state.load * 0.22);
  state.smokeTime += dt * (0.95 + state.load * 0.90);

  state.yaw += (desiredYaw - state.yaw) * Math.min(1.0, dt * 5.5);
  state.pitch += (desiredPitch - state.pitch) * Math.min(1.0, dt * 5.5);
  state.zoom += (desiredZoom - state.zoom) * Math.min(1.0, dt * 5.0);

  dioramaGroup.rotation.y = state.yaw;
  dioramaGroup.rotation.x = state.pitch;
  dioramaGroup.position.y = Math.sin(t * 0.9) * 0.010;
  camera.position.z = state.baseCamZ / state.zoom;

  updateExpressions(t, dt);

  if (meshUniforms) {
    meshUniforms.uTime.value = t;
    meshUniforms.uFlowTime.value = state.flowTime;
    meshUniforms.uLoad.value = state.load;
    meshUniforms.uFaceIndex.value = state.activeFaceIndex;
  }
  if (smokeUniforms) {
    smokeUniforms.uSmokeTime.value = state.smokeTime;
    smokeUniforms.uLoad.value = state.load;
  }
  if (dropUniforms) {
    dropUniforms.uFlowTime.value = state.flowTime;
    dropUniforms.uLoad.value = state.load;
  }
  if (splashUniforms) {
    splashUniforms.uFlowTime.value = state.flowTime;
    splashUniforms.uLoad.value = state.load;
  }
  if (mistUniforms) {
    mistUniforms.uFlowTime.value = state.flowTime;
    mistUniforms.uLoad.value = state.load;
  }
  if (emberUniforms) {
    emberUniforms.uSmokeTime.value = state.smokeTime;
    emberUniforms.uLoad.value = state.load;
  }
  if (rainUniforms) {
    rainUniforms.uRainTime.value = state.smokeTime;
    rainUniforms.uLoad.value = state.load;
  }

  postUniforms.uTime.value = t;
  postUniforms.uGlitch.value = state.glitch;

  burnReadout.textContent = `${state.kwh.toFixed(1).padStart(5, '0')} KWH`;
  const highLoad = state.load > 0.35;
  heatDot.classList.toggle('hot', highLoad);
  btnCompute.classList.toggle('burning', highLoad);
  tierLabel.textContent = highLoad ? 'SURGE · $0.00' : 'TIER 0 · $0.00';

  renderer.setRenderTarget(renderTarget);
  renderer.render(scene, camera);

  renderer.setRenderTarget(null);
  renderer.render(postScene, postCamera);
}

// --- Bulletproof Keep-Awake (Screen Wake Lock + silent inline video fallback for mobile) ---
let wakeLock = null;
let keepAwakeVideo = null;

function startKeepAwakeVideo() {
  if (keepAwakeVideo) {
    if (keepAwakeVideo.paused) keepAwakeVideo.play().catch(() => {});
    return;
  }
  try {
    const c = document.createElement('canvas');
    c.width = 2;
    c.height = 2;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#050608';
    ctx.fillRect(0, 0, 2, 2);
    if (!c.captureStream) return;

    const v = document.createElement('video');
    v.srcObject = c.captureStream(1);
    v.muted = true;
    v.loop = true;
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.setAttribute('muted', '');
    v.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0.001;pointer-events:none;bottom:0;right:0;';
    document.body.appendChild(v);
    keepAwakeVideo = v;
    v.play().catch(() => {});
  } catch (_) {
    // Fallback ignored if unsupported
  }
}

async function requestWakeLock() {
  if (document.hidden) return;
  startKeepAwakeVideo();
  if (!('wakeLock' in navigator)) return;
  try {
    if (wakeLock && !wakeLock.released) return;
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      if (!document.hidden) setTimeout(requestWakeLock, 500);
    });
  } catch (_) {
    // Will retry automatically on first touch gesture
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) requestWakeLock();
});
window.addEventListener('pointerdown', requestWakeLock, { passive: true });
window.addEventListener('touchstart', requestWakeLock, { passive: true });

buildDiorama().then(() => {
  requestWakeLock();
  animate();
});
