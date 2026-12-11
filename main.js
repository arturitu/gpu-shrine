import * as THREE from 'three';

const VERSION = '4';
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

// --- State ---
const state = {
  surge: 0.0,         // Smooth compute-surge intensity (0..1)
  targetSurge: 0.0,
  surgeWave: 1.5,     // Traveling cyan pulse down the waterfall (0..1.5)
  kwh: 0.0,
  glitch: 0.0,
  holdingCompute: false,
  targetYaw: 0,
  targetPitch: 0,
  yaw: 0,
  pitch: 0,
  zoom: 1.0,
  targetZoom: 1.0,
  baseCamZ: 3.45,
  gyroYaw: 0,
  gyroPitch: 0,
  lastInteraction: -10,
  autoMode: false,
  autoPhase: 0,
  autoSurgeFired: false,

  // Discrete zero-fade facial expression controller
  // 0 = albedo (looking at camera), 1 = lookdown (looking at crowd), 2 = blink (shut), 3 = overload (subliminal snap)
  gazeState: 0,       // 0 or 1 (swaps ONLY while eyes are shut during a blink!)
  wantGazeToggle: false,
  blinkActive: false,
  blinkTimer: 0,
  blinkDuration: 0.13,
  nextBlinkAt: 2.0,
  doubleBlink: false,
  pendingSecondBlink: false,
  overloadSnapTimer: 0,
  activeFaceIndex: 0,
};

// --- DOM ---
const canvas = document.getElementById('canvas');
const loaderEl = document.getElementById('loader');
const hudTop = document.getElementById('hud-top');
const hudBottom = document.getElementById('hud-bottom');
const btnCompute = document.getElementById('btn-compute');
const tierLabel = document.getElementById('tier-label');
const burnReadout = document.getElementById('burn-readout');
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

// Full-resolution offscreen render target for crisp HD post-processing (vignette + 1-frame snap glitch)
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

      // Crisp 1-frame horizontal CRT slice snap during subliminal mask-slip
      if (uGlitch > 0.01) {
        float row = floor(uv.y * 34.0);
        float rnd = hash11(row + floor(uTime * 30.0));
        if (rnd > 0.74) {
          uv.x += (rnd - 0.87) * 0.11 * uGlitch;
        }
      }

      vec3 col = texture2D(tDiffuse, uv).rgb;

      if (uGlitch > 0.02) {
        float ca = 0.004 * uGlitch;
        col.r = texture2D(tDiffuse, uv + vec2(ca, 0.0)).r;
        col.b = texture2D(tDiffuse, uv - vec2(ca, 0.0)).b;
      }

      // Soft cinematic vignette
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

function prepareDepth(depthRGBA, albedoRGBA, size) {
  const raw = new Float32Array(size * size);
  const visible = new Uint8Array(size * size);

  for (let i = 0; i < size * size; i++) {
    const d = depthRGBA[i * 4] / 255.0;
    const r = albedoRGBA[i * 4] / 255.0;
    const g = albedoRGBA[i * 4 + 1] / 255.0;
    const b = albedoRGBA[i * 4 + 2] / 255.0;
    const lum = r * 0.299 + g * 0.587 + b * 0.114;
    raw[i] = d;
    if (d > 0.025 || lum > 0.04) visible[i] = 1;
  }

  // Preserve thin structures (pylons/wires) with near-zero depth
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

  // Edge-preserving bilateral smooth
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
let steamUniforms = null;
let splashUniforms = null;
let dropUniforms = null;
let particleUniforms = null;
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
  const normalTex = makeTex(normalImg);
  const maskTex = makeTex(maskImg);

  const depthRGBA = getGridPixels(depthImg, MESH_RES);
  const maskRGBA = getGridPixels(maskImg, MESH_RES);
  const albedoRGBA = getGridPixels(albedoImg, MESH_RES);

  const { depth, visible } = prepareDepth(depthRGBA, albedoRGBA, MESH_RES);

  const vertexCount = MESH_RES * MESH_RES;
  const positions = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const masks = new Float32Array(vertexCount * 3);
  const steepness = new Float32Array(vertexCount);

  const steamPos = [];
  const steamCol = [];
  const steamSeed = [];

  for (let y = 0; y < MESH_RES; y++) {
    for (let x = 0; x < MESH_RES; x++) {
      const idx = y * MESH_RES + x;
      const u = x / (MESH_RES - 1);
      const v = 1.0 - y / (MESH_RES - 1);
      const d = depth[idx];

      const px = (u - 0.5) * 1.94;
      const py = (v - 0.5) * 1.94;
      const pz = (d - 0.45) * DEPTH_SCALE;

      positions[idx * 3] = px;
      positions[idx * 3 + 1] = py;
      positions[idx * 3 + 2] = pz;

      uvs[idx * 2] = u;
      uvs[idx * 2 + 1] = v;

      const mR = maskRGBA[idx * 4] / 255.0;
      const mG = maskRGBA[idx * 4 + 1] / 255.0;
      const mB = maskRGBA[idx * 4 + 2] / 255.0;
      masks[idx * 3] = mR;
      masks[idx * 3 + 1] = mG;
      masks[idx * 3 + 2] = mB;

      const dR = x < MESH_RES - 1 ? depth[idx + 1] : d;
      const dL = x > 0 ? depth[idx - 1] : d;
      const dD = y < MESH_RES - 1 ? depth[idx + MESH_RES] : d;
      const dU = y > 0 ? depth[idx - MESH_RES] : d;
      steepness[idx] = Math.min(1.0, (Math.abs(d - dR) + Math.abs(d - dL) + Math.abs(d - dD) + Math.abs(d - dU)) * 2.4);

      if (mG > 0.35 && y < MESH_RES * 0.52 && x % 2 === 0 && y % 2 === 0) {
        const sr = albedoRGBA[idx * 4] / 255.0;
        const sg = albedoRGBA[idx * 4 + 1] / 255.0;
        const sb = albedoRGBA[idx * 4 + 2] / 255.0;
        if (sr * 0.3 + sg * 0.59 + sb * 0.11 > 0.035) {
          steamPos.push(px, py, (0.34 - 0.45) * DEPTH_SCALE);
          steamCol.push(sr, sg, sb);
          steamSeed.push(Math.random(), 0.6 + Math.random() * 0.8);
        }
      }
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
    tNormals: { value: normalTex },
    tMask: { value: maskTex },
    uTime: { value: 0 },
    uSurge: { value: 0 },
    uSurgeWave: { value: 1.5 },
    uFaceIndex: { value: 0 }, // Discrete integer 0..3 (NO ghost-fading!)
  };

  const meshMat = new THREE.ShaderMaterial({
    uniforms: meshUniforms,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec3 aMask;
      attribute float aSteep;
      uniform float uTime;
      uniform float uSurge;

      varying vec2 vUv;
      varying float vSteep;

      void main() {
        vec3 pos = position;
        float t = uTime;

        float isWind = smoothstep(0.35, 0.7, aMask.g);
        float isLiquid = smoothstep(0.35, 0.7, aMask.b);

        // Subtle physical surface ripple on waterfall & pool
        if (isLiquid > 0.05) {
          float isWaterfall = smoothstep(0.33, 0.40, uv.y);
          float speed = 7.0 + uSurge * 7.0;
          pos.z += sin(uv.y * 72.0 + t * speed + uv.x * 22.0) * 0.005 * isWaterfall * isLiquid;

          float poolDist = length(uv - vec2(0.45, 0.30));
          pos.y += sin(poolDist * 95.0 - t * (4.2 + uSurge * 4.0)) * 0.003 * (1.0 - isWaterfall) * isLiquid;
        }

        // Gentle breeze sway on hanging roots & cables under the island
        if (isWind > 0.05) {
          float isRoots = 1.0 - smoothstep(0.42, 0.50, uv.y);
          pos.x += sin(t * 2.1 + pos.x * 6.0) * 0.012 * isRoots * isWind;
          pos.z += cos(t * 1.7 + pos.x * 5.0) * 0.007 * isRoots * isWind;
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
      uniform sampler2D tNormals;
      uniform sampler2D tMask;
      uniform float uTime;
      uniform float uSurge;
      uniform float uSurgeWave;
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

      // Sample active expression texture cleanly with zero ghosting
      vec3 sampleScene(vec2 uv) {
        if (uFaceIndex == 1) return texture2D(tLookDown, uv).rgb;
        if (uFaceIndex == 2) return texture2D(tBlink, uv).rgb;
        if (uFaceIndex == 3) return texture2D(tOverload, uv).rgb;
        return texture2D(tAlbedo, uv).rgb;
      }

      // Mask-safe texture fetch so flow-map advection never bleeds non-water pixels into streams
      vec3 sampleWaterSafe(vec2 uv, vec3 fallbackCol) {
        float mB = texture2D(tMask, uv).b;
        if (mB < 0.38) return fallbackCol;
        return sampleScene(uv);
      }

      void main() {
        vec3 m = texture2D(tMask, vUv).rgb;
        float isHeat = smoothstep(0.32, 0.68, m.r) * (1.0 - smoothstep(0.3, 0.6, m.b));
        float isLiquid = smoothstep(0.32, 0.68, m.b);
        float isWaterfall = smoothstep(0.33, 0.385, vUv.y);

        vec3 baseCol = sampleScene(vUv);
        vec3 col = baseCol;

        // Subtle ambient occlusion on steep depth transitions
        col *= 1.0 - smoothstep(0.45, 1.0, vSteep) * 0.30;

        // --- REALISTIC DUAL-PHASE FLOW-MAP WATER (BLUE MASK) ---
        if (isLiquid > 0.02) {
          float flowRate = 1.15 + uSurge * 1.1;

          if (isWaterfall > 0.05) {
            // Dual-phase ping-pong UV advection actually moves the painted waterfall downward!
            float pA = fract(uTime * flowRate);
            float pB = fract(uTime * flowRate + 0.5);
            float blend = abs(2.0 * pA - 1.0);

            float flowDist = 0.036;
            float swayA = (vnoise(vec2(vUv.x * 42.0, vUv.y * 16.0 + uTime * 3.0)) - 0.5) * 0.003;
            float swayB = (vnoise(vec2(vUv.x * 42.0 + 7.1, vUv.y * 16.0 + uTime * 3.0)) - 0.5) * 0.003;

            // Sampling upward in UV (+y) makes texture detail travel DOWNWARD visually
            vec2 uvA = vUv + vec2(swayA, pA * flowDist);
            vec2 uvB = vUv + vec2(swayB, pB * flowDist);

            vec3 wA = sampleWaterSafe(uvA, baseCol);
            vec3 wB = sampleWaterSafe(uvB, baseCol);
            vec3 advected = mix(wA, wB, blend);

            // Fine vertical silk foam ribbons rushing down at two speeds
            float ribbon1 = fbm(vec2(vUv.x * 75.0, vUv.y * 10.0 + uTime * (4.2 + uSurge * 4.5)));
            float ribbon2 = vnoise(vec2(vUv.x * 120.0 + 4.3, vUv.y * 18.0 + uTime * (6.8 + uSurge * 6.0)));
            float silk = smoothstep(0.46, 0.85, ribbon1 * 0.65 + ribbon2 * 0.42);
            float sparkle = pow(smoothstep(0.72, 0.98, ribbon2), 3.0);

            // Traveling cyan data-surge wave rushing down the waterfall when + FREE COMPUTE is triggered
            float waveY = 0.72 - uSurgeWave * 0.46; // Travels from eyes/mouth (0.72) down to pool (0.26)
            float surgeBand = exp(-pow((vUv.y - waveY) * 14.0, 2.0)) * step(uSurgeWave, 1.25);

            vec3 waterfallCol = advected
              + vec3(0.75, 0.97, 1.0) * silk * 0.24
              + vec3(1.0) * sparkle * 0.30
              + vec3(0.45, 0.96, 1.0) * surgeBand * 0.55;

            col = mix(col, waterfallCol, isLiquid * isWaterfall);
          }

          if (isWaterfall < 0.95) {
            // Glowing pool: radial outward flow-map advection from the 3 splash zones + caustics
            vec2 cMain = vec2(0.45, 0.30);
            vec2 cLeft = vec2(0.37, 0.32);
            vec2 cRight = vec2(0.53, 0.31);

            vec2 dir = normalize((vUv - cMain) + vec2(0.0001));
            float pA = fract(uTime * (0.65 + uSurge * 0.5));
            float pB = fract(uTime * (0.65 + uSurge * 0.5) + 0.5);
            float blend = abs(2.0 * pA - 1.0);

            // Sampling inward (-dir) makes ripples travel OUTWARD
            vec3 pColA = sampleWaterSafe(vUv - dir * pA * 0.014, baseCol);
            vec3 pColB = sampleWaterSafe(vUv - dir * pB * 0.014, baseCol);
            vec3 poolAdv = mix(pColA, pColB, blend);

            float dMain = length((vUv - cMain) * vec2(1.0, 1.55));
            float dLeft = length((vUv - cLeft) * vec2(1.0, 1.55));
            float dRight = length((vUv - cRight) * vec2(1.0, 1.55));

            float rMain = 0.5 + 0.5 * sin(dMain * 115.0 - uTime * (5.4 + uSurge * 4.5));
            float rLeft = 0.5 + 0.5 * sin(dLeft * 135.0 - uTime * (4.8 + uSurge * 3.8));
            float rRight = 0.5 + 0.5 * sin(dRight * 135.0 - uTime * (5.0 + uSurge * 3.8));
            float ripples = rMain * exp(-dMain * 7.5) + rLeft * exp(-dLeft * 10.5) + rRight * exp(-dRight * 10.5);

            // Expanding pool ring when the data-surge wave hits the pool
            float poolSurgeR = max(0.0, (uSurgeWave - 0.85) * 0.45);
            float poolSurgeRing = exp(-pow((dMain - poolSurgeR) * 24.0, 2.0)) * step(0.85, uSurgeWave) * step(uSurgeWave, 1.45);

            // Soft frothy white foam right under the 3 waterfall impacts
            float foamSplash = (exp(-dMain * 26.0) + exp(-dLeft * 36.0) + exp(-dRight * 36.0))
                             * (0.65 + 0.35 * vnoise(vUv * 80.0 + uTime * 4.0));

            float caustic = fbm(vec2(vUv.x * 36.0 + uTime * 0.32, vUv.y * 44.0 - uTime * 0.38));

            vec3 poolCol = poolAdv
              + vec3(0.32, 0.94, 1.0) * (ripples * 0.24 + smoothstep(0.48, 0.84, caustic) * 0.16 + poolSurgeRing * 0.55)
              + vec3(0.90, 0.99, 1.0) * foamSplash * 0.35;

            col = mix(col, poolCol, isLiquid * (1.0 - isWaterfall));
          }
        }

        // --- SUBTLE LIVING GLOW ON GPU CORES, LEDS & SMARTPHONE SCREENS (RED MASK) ---
        if (isHeat > 0.02) {
          float isPhone = 1.0 - smoothstep(0.36, 0.44, vUv.y);
          float flicker = 0.5 + 0.5 * sin(uTime * (5.0 + uSurge * 9.0) + vUv.x * 41.0 + vUv.y * 33.0);

          // Tiny phones flare bright when a compute surge ripples through the pool!
          float phoneSurge = smoothstep(0.82, 1.05, uSurgeWave) * (1.0 - smoothstep(1.15, 1.48, uSurgeWave));
          vec3 phoneGlow = vec3(0.65, 0.97, 1.0) * (0.28 + flicker * 0.35 + phoneSurge * 0.95);

          // Subtle breathing glow on internal GPU furnace & server LEDs (natural, never overblown)
          vec3 gpuGlow = vec3(1.0, 0.42, 0.10) * (0.12 + flicker * 0.16 + uSurge * 0.28);

          col += mix(gpuGlow, phoneGlow, isPhone) * isHeat;
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  dioramaGroup.add(new THREE.Mesh(meshGeo, meshMat));

  // 2. Soft billowing 3D Gaussian splats for the rising chimney steam
  if (steamPos.length > 0) {
    const sGeo = new THREE.BufferGeometry();
    sGeo.setAttribute('position', new THREE.Float32BufferAttribute(steamPos, 3));
    sGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(steamCol, 3));
    sGeo.setAttribute('aSeed', new THREE.Float32BufferAttribute(steamSeed, 2));

    steamUniforms = {
      uTime: { value: 0 },
      uSurge: { value: 0 },
      uSize: { value: 24.0 },
    };

    const sMat = new THREE.ShaderMaterial({
      uniforms: steamUniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
      vertexShader: /* glsl */ `
        attribute vec3 aColor;
        attribute vec2 aSeed;
        uniform float uTime;
        uniform float uSurge;
        uniform float uSize;
        varying vec3 vColor;
        varying float vAlpha;

        void main() {
          vec3 p = position;
          float cycle = fract(aSeed.x + uTime * aSeed.y * (0.20 + uSurge * 0.35));
          p.y += cycle * 0.15;
          p.x += sin(uTime * 1.6 + aSeed.x * 18.0) * 0.025;
          p.z += cos(uTime * 1.3 + aSeed.x * 14.0) * 0.018;

          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = uSize * (0.75 + cycle * 0.9) * (3.2 / max(-mv.z, 0.5));

          vColor = aColor;
          vAlpha = sin(cycle * 3.14159) * 0.32;
        }
      `,
      fragmentShader: /* glsl */ `
        precision mediump float;
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
          vec2 c = gl_PointCoord * 2.0 - 1.0;
          float r2 = dot(c, c);
          if (r2 > 1.0) discard;
          float g = exp(-3.0 * r2);
          gl_FragColor = vec4(vColor, g * vAlpha);
        }
      `,
    });

    dioramaGroup.add(new THREE.Points(sGeo, sMat));
  }

  buildFallingDrops();
  buildWaterSplashes();
  buildParticles();
  resize();
  loaderEl.classList.add('hidden');
}

// --- Falling Water Droplets Rushing Down the 3 Streams ---
function buildFallingDrops() {
  const count = isMobile ? 120 : 180;
  const startPos = new Float32Array(count * 3);
  const fallInfo = new Float32Array(count * 3); // x: phase, y: speed, z: fallHeight

  const streams = [
    { x: -0.05, yTop: 0.14, z: 0.08, h: 0.52, w: 0.055 }, // Main mouth stream
    { x: -0.15, yTop: 0.27, z: 0.06, h: 0.36, w: 0.025 }, // Left eye stream
    { x:  0.07, yTop: 0.24, z: 0.06, h: 0.36, w: 0.025 }, // Right eye stream
    { x: -0.21, yTop: -0.07, z: 0.05, h: 0.27, w: 0.03 }, // Left overflow ledge -> pool
    { x:  0.06, yTop: -0.11, z: 0.05, h: 0.25, w: 0.03 }, // Right overflow ledge -> pool
  ];

  for (let i = 0; i < count; i++) {
    const s = streams[i % streams.length];
    startPos[i * 3] = s.x + (Math.random() - 0.5) * s.w;
    startPos[i * 3 + 1] = s.yTop;
    startPos[i * 3 + 2] = s.z + (Math.random() - 0.5) * 0.025;

    fallInfo[i * 3] = Math.random();
    fallInfo[i * 3 + 1] = 0.85 + Math.random() * 0.75;
    fallInfo[i * 3 + 2] = s.h;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(startPos, 3));
  geo.setAttribute('aFall', new THREE.BufferAttribute(fallInfo, 3));

  dropUniforms = {
    uTime: { value: 0 },
    uSurge: { value: 0 },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms: dropUniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aFall;
      uniform float uTime;
      uniform float uSurge;
      varying float vAlpha;

      void main() {
        float life = fract(aFall.x + uTime * aFall.y * (1.15 + uSurge * 1.1));
        vec3 p = position;
        // Gravity-accelerated fall downward
        p.y -= (life * 0.45 + life * life * 0.55) * aFall.z;
        p.x -= life * 0.02;

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (3.4 + uSurge * 1.8) * (3.2 / max(-mv.z, 0.5));
        vAlpha = sin(life * 3.14159) * (0.48 + uSurge * 0.35);
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
      varying float vAlpha;
      void main() {
        // Vertically stretched water droplet streak
        vec2 c = (gl_PointCoord - 0.5) * vec2(2.6, 1.4);
        float r2 = dot(c, c);
        if (r2 > 1.0) discard;
        gl_FragColor = vec4(0.82, 0.99, 1.0, exp(-2.4 * r2) * vAlpha);
      }
    `,
  });

  dioramaGroup.add(new THREE.Points(geo, mat));
}

// --- Parabolic Waterfall Splash & Mist Droplets ---
function buildWaterSplashes() {
  const count = isMobile ? 160 : 240;
  const pos = new Float32Array(count * 3);
  const vel = new Float32Array(count * 3);
  const seeds = new Float32Array(count * 2);

  const sources = [
    { x: -0.09, y: -0.37, z: 0.07, spread: 0.075 },
    { x: -0.22, y: -0.34, z: 0.05, spread: 0.05 },
    { x:  0.06, y: -0.36, z: 0.06, spread: 0.05 },
    { x: -0.18, y: -0.08, z: 0.04, spread: 0.035 },
    { x:  0.09, y: -0.12, z: 0.04, spread: 0.035 },
  ];

  for (let i = 0; i < count; i++) {
    const src = sources[i % sources.length];
    pos[i * 3] = src.x + (Math.random() - 0.5) * src.spread;
    pos[i * 3 + 1] = src.y + (Math.random() - 0.5) * 0.02;
    pos[i * 3 + 2] = src.z + (Math.random() - 0.5) * 0.03;

    const angle = Math.random() * Math.PI * 2;
    const radial = 0.03 + Math.random() * 0.085;
    vel[i * 3] = Math.cos(angle) * radial;
    vel[i * 3 + 1] = 0.08 + Math.random() * 0.14;
    vel[i * 3 + 2] = Math.sin(angle) * radial;

    seeds[i * 2] = Math.random();
    seeds[i * 2 + 1] = 0.85 + Math.random() * 0.85;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aVel', new THREE.BufferAttribute(vel, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 2));

  splashUniforms = {
    uTime: { value: 0 },
    uSurge: { value: 0 },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms: splashUniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aVel;
      attribute vec2 aSeed;
      uniform float uTime;
      uniform float uSurge;
      varying float vAlpha;

      void main() {
        float life = fract(aSeed.x + uTime * aSeed.y * (0.95 + uSurge * 0.85));
        vec3 p = position;
        p.x += aVel.x * life * (1.0 + uSurge * 0.45);
        p.y += aVel.y * life * (1.0 + uSurge * 0.35) - 0.19 * life * life;
        p.z += aVel.z * life;

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (5.2 + uSurge * 2.0) * (1.1 - life * 0.55) * (3.2 / max(-mv.z, 0.5));
        vAlpha = sin(life * 3.14159) * (0.58 + uSurge * 0.30);
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
      varying float vAlpha;
      void main() {
        vec2 c = gl_PointCoord * 2.0 - 1.0;
        float r2 = dot(c, c);
        if (r2 > 1.0) discard;
        gl_FragColor = vec4(0.78, 0.98, 1.0, exp(-2.6 * r2) * vAlpha);
      }
    `,
  });

  dioramaGroup.add(new THREE.Points(geo, mat));
}

// --- Atmospheric Floating Token Motes & GPU Embers ---
function buildParticles() {
  const count = isMobile ? 140 : 200;
  const pos = new Float32Array(count * 3);
  const seeds = new Float32Array(count * 3);

  for (let i = 0; i < count; i++) {
    const isToken = i % 2 === 0 ? 1.0 : 0.0;
    if (isToken > 0.5) {
      pos[i * 3] = (Math.random() - 0.5) * 0.65 - 0.05;
      pos[i * 3 + 1] = -0.45 + Math.random() * 0.50;
      pos[i * 3 + 2] = 0.06 + Math.random() * 0.18;
    } else {
      pos[i * 3] = (Math.random() - 0.5) * 0.58 + 0.08;
      pos[i * 3 + 1] = 0.18 + Math.random() * 0.65;
      pos[i * 3 + 2] = -0.02 + Math.random() * 0.20;
    }
    seeds[i * 3] = Math.random();
    seeds[i * 3 + 1] = 0.45 + Math.random() * 0.9;
    seeds[i * 3 + 2] = isToken;
  }

  const pGeo = new THREE.BufferGeometry();
  pGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  pGeo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 3));

  particleUniforms = {
    uTime: { value: 0 },
    uSurge: { value: 0 },
  };

  const pMat = new THREE.ShaderMaterial({
    uniforms: particleUniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aSeed;
      uniform float uTime;
      uniform float uSurge;
      varying float vType;
      varying float vAlpha;

      void main() {
        vec3 p = position;
        float phase = aSeed.x;
        float speed = aSeed.y;
        float isToken = aSeed.z;
        vType = isToken;

        float cycle = fract(phase + uTime * speed * (0.14 + uSurge * 0.36));
        if (isToken > 0.5) {
          p.y += cycle * (0.35 + uSurge * 0.35);
          p.x += sin(uTime * 2.0 + phase * 25.0) * 0.035;
          vAlpha = sin(cycle * 3.14159) * (0.38 + uSurge * 0.55);
        } else {
          p.y += cycle * (0.45 + uSurge * 0.45);
          p.x += cos(uTime * 2.4 + phase * 31.0) * 0.05;
          vAlpha = sin(cycle * 3.14159) * (0.22 + uSurge * 0.65);
        }

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (3.8 + uSurge * 1.4) * (3.2 / max(-mv.z, 0.5));
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
      varying float vType;
      varying float vAlpha;
      void main() {
        vec2 c = gl_PointCoord * 2.0 - 1.0;
        float r2 = dot(c, c);
        if (r2 > 1.0) discard;
        vec3 col = vType > 0.5 ? vec3(0.45, 0.95, 1.0) : vec3(1.0, 0.46, 0.14);
        gl_FragColor = vec4(col, exp(-2.2 * r2) * vAlpha);
      }
    `,
  });

  dioramaGroup.add(new THREE.Points(pGeo, pMat));
}

// --- Resize (Native Full HD) ---
function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const dpr = Math.min(window.devicePixelRatio, 2);

  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();

  const fitAspect = Math.min(camera.aspect, 1.0);
  state.baseCamZ = 3.45 / Math.max(fitAspect, 0.56);

  renderTarget.setSize(Math.round(w * dpr), Math.round(h * dpr));
}

window.addEventListener('resize', resize);

// --- Touch, Pinch-to-Zoom & Mouse Controls ---
const activePointers = new Map();
let lastDragX = 0;
let lastDragY = 0;
let lastPinchDist = 0;
const MAX_YAW = THREE.MathUtils.degToRad(9.5);
const MAX_PITCH = THREE.MathUtils.degToRad(6.5);
const MIN_ZOOM = 0.95;
const MAX_ZOOM = 2.4;

function markInteraction(nowSec) {
  state.lastInteraction = nowSec;
  if (state.autoMode) {
    state.autoMode = false;
    hudTop.classList.remove('auto-hidden');
    hudBottom.classList.remove('auto-hidden');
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

// --- Compute Surge Action (+ FREE COMPUTE) ---
function triggerComputeSurge(manual = true) {
  if (manual) markInteraction(clock.elapsedTime);
  state.targetSurge = 1.0;
  state.surgeWave = 0.0; // Launch glowing cyan data-wave down waterfalls -> pool -> smartphones
  state.kwh += 28.0 + Math.random() * 24.0;

  // Subliminal mask-slip: crisp instantaneous snap into overload.jpg + 1-frame CRT slice
  state.overloadSnapTimer = 0.28 + Math.random() * 0.14;
  state.glitch = 0.85;
}

btnCompute.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  state.holdingCompute = true;
  triggerComputeSurge(true);
});
window.addEventListener('pointerup', () => {
  state.holdingCompute = false;
});
window.addEventListener('pointercancel', () => {
  state.holdingCompute = false;
});

// --- Zero-Fade Snappy Facial Expression Controller ---
// Swaps gaze (albedo <-> lookdown) ONLY behind a crisp blink so there is ZERO double-exposure fade!
function updateExpressions(t, dt) {
  // 1) Subliminal overload snap takes top priority (instantaneous 100%, no slow fade)
  if (state.overloadSnapTimer > 0) {
    state.overloadSnapTimer -= dt;
    state.activeFaceIndex = 3;
    if (state.overloadSnapTimer <= 0) {
      // Crisp 1-frame snap glitch on exit back to sweet smile
      state.glitch = Math.max(state.glitch, 0.45);
    }
    return;
  }

  // 2) Trigger periodic blinks (and hide gaze shifts inside them!)
  if (!state.blinkActive && t >= state.nextBlinkAt) {
    state.blinkActive = true;
    state.blinkTimer = 0;
    state.blinkDuration = 0.125;
    state.wantGazeToggle = Math.random() < 0.55; // ~55% of blinks shift gaze (camera <-> crowd)
    state.doubleBlink = !state.wantGazeToggle && Math.random() < 0.25;
    state.pendingSecondBlink = state.doubleBlink;
  }

  if (state.blinkActive) {
    state.blinkTimer += dt;

    // Swap gaze cleanly at the midpoint of the closed-eye frame!
    if (state.wantGazeToggle && state.blinkTimer >= state.blinkDuration * 0.5) {
      state.gazeState = state.gazeState === 0 ? 1 : 0;
      state.wantGazeToggle = false;
    }

    if (state.blinkTimer < state.blinkDuration) {
      state.activeFaceIndex = 2; // Eyes cleanly shut (100% blink.jpg)
      return;
    } else if (state.pendingSecondBlink) {
      // Short 90ms open gap before second blink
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
    hudTop.classList.add('auto-hidden');
    hudBottom.classList.add('auto-hidden');
  }

  let desiredYaw, desiredPitch, desiredZoom;

  if (state.autoMode) {
    // Seamless 14-second cinematic loop for hands-free mobile video capture
    state.autoPhase += dt;
    const cycle = (state.autoPhase % 14.0) / 14.0;

    desiredYaw = Math.sin(cycle * Math.PI * 2.0) * THREE.MathUtils.degToRad(7.5);
    desiredPitch = Math.sin(cycle * Math.PI * 4.0) * THREE.MathUtils.degToRad(3.0);

    // Gentle zoom-in around the mid-cycle compute surge
    const zoomWave = Math.sin(Math.max(0, Math.min(1, (cycle - 0.32) / 0.56)) * Math.PI);
    desiredZoom = 1.0 + zoomWave * 0.34;

    // Fire one clean compute surge + subliminal mask-slip per loop
    if (cycle > 0.56 && cycle < 0.62 && !state.autoSurgeFired) {
      state.autoSurgeFired = true;
      triggerComputeSurge(false);
    } else if (cycle < 0.2) {
      state.autoSurgeFired = false;
    }
  } else {
    if (state.holdingCompute && state.surgeWave > 0.95) {
      triggerComputeSurge(true);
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

  // Smooth compute-surge decay & traveling wave down waterfalls -> pool -> smartphones
  state.targetSurge = Math.max(0.0, state.targetSurge - dt * 0.48);
  state.surge += (state.targetSurge - state.surge) * Math.min(1.0, dt * 7.0);
  if (state.surgeWave < 1.6) {
    state.surgeWave += dt * 1.35;
  }
  state.glitch = Math.max(0.0, state.glitch - dt * 4.2);
  state.kwh += dt * (0.9 + state.surge * 65.0);

  // Tiny subtle zoom pulse when a surge fires
  const surgePush = state.surge * 0.045;

  state.yaw += (desiredYaw - state.yaw) * Math.min(1.0, dt * 5.5);
  state.pitch += (desiredPitch - state.pitch) * Math.min(1.0, dt * 5.5);
  state.zoom += (desiredZoom + surgePush - state.zoom) * Math.min(1.0, dt * 5.0);

  dioramaGroup.rotation.y = state.yaw;
  dioramaGroup.rotation.x = state.pitch;
  dioramaGroup.position.y = Math.sin(t * 0.9) * 0.010;
  camera.position.z = state.baseCamZ / state.zoom;

  updateExpressions(t, dt);

  if (meshUniforms) {
    meshUniforms.uTime.value = t;
    meshUniforms.uSurge.value = state.surge;
    meshUniforms.uSurgeWave.value = state.surgeWave;
    meshUniforms.uFaceIndex.value = state.activeFaceIndex;
  }
  if (steamUniforms) {
    steamUniforms.uTime.value = t;
    steamUniforms.uSurge.value = state.surge;
  }
  if (dropUniforms) {
    dropUniforms.uTime.value = t;
    dropUniforms.uSurge.value = state.surge;
  }
  if (splashUniforms) {
    splashUniforms.uTime.value = t;
    splashUniforms.uSurge.value = state.surge;
  }
  if (particleUniforms) {
    particleUniforms.uTime.value = t;
    particleUniforms.uSurge.value = state.surge;
  }

  postUniforms.uTime.value = t;
  postUniforms.uGlitch.value = state.glitch;

  burnReadout.textContent = `${state.kwh.toFixed(1)} kWh`;
  const surging = state.surge > 0.25;
  heatDot.classList.toggle('hot', surging);
  btnCompute.classList.toggle('burning', surging);
  tierLabel.textContent = surging ? 'SURGE · $0.00' : 'FREE TIER · $0.00';

  renderer.setRenderTarget(renderTarget);
  renderer.render(scene, camera);

  renderer.setRenderTarget(null);
  renderer.render(postScene, postCamera);
}

buildDiorama().then(() => {
  animate();
});
