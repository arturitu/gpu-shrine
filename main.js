import * as THREE from 'three';

const VERSION = '8';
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
  load: 0.0,          // Sustained compute load (0..1): drives water caudal, splashes & smoke density
  targetLoad: 0.0,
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
  autoSnapFired: false,

  // Discrete zero-fade facial expression controller
  // 0 = albedo (camera), 1 = lookdown (crowd), 2 = blink (shut), 3 = overload (subliminal snap)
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

// Prepare depth while REMOVING the baked static smoke from the images (upper green mask where depth is empty)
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

      // Strip static painted chimney smoke (upper green mask with near-zero solid depth)
      const isBakedSmoke = y < size * 0.54 && mG > 0.12 && d < 0.12;
      raw[i] = isBakedSmoke ? 0.0 : d;

      if (!isBakedSmoke && (d > 0.025 || lum > 0.055)) {
        visible[i] = 1;
      }
    }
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
let smokeUniforms = null;
let dropUniforms = null;
let splashUniforms = null;
let mistUniforms = null;
let emberUniforms = null;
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
      uniform float uLoad;

      varying vec2 vUv;
      varying float vSteep;

      void main() {
        vec3 pos = position;
        float t = uTime;

        float isWind = smoothstep(0.35, 0.7, aMask.g);
        float isLiquid = smoothstep(0.35, 0.7, aMask.b);

        // Realistic hydrodynamic ripple on waterfall & pool surface (stronger with higher caudal)
        if (isLiquid > 0.05) {
          float isWaterfall = smoothstep(0.33, 0.40, uv.y);
          float speed = 7.5 + uLoad * 9.5;
          float amp = 0.0045 + uLoad * 0.0055;
          pos.z += sin(uv.y * 74.0 + t * speed + uv.x * 24.0) * amp * isWaterfall * isLiquid;

          float poolDist = length(uv - vec2(0.45, 0.30));
          pos.y += sin(poolDist * 98.0 - t * (4.4 + uLoad * 5.0)) * (0.003 + uLoad * 0.0035) * (1.0 - isWaterfall) * isLiquid;
        }

        // Gentle breeze sway on dangling roots & cables under the island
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
      uniform sampler2D tDepth;
      uniform sampler2D tNormals;
      uniform sampler2D tMask;
      uniform float uTime;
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

      vec3 sampleWaterSafe(vec2 uv, vec3 fallbackCol) {
        float mB = texture2D(tMask, uv).b;
        if (mB < 0.38) return fallbackCol;
        return sampleScene(uv);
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

        vec3 baseCol = sampleScene(vUv);
        vec3 col = baseCol;

        // Fade any feathered edge of baked smoke cleanly into the background color
        col = mix(col, vec3(0.0196, 0.0235, 0.0314), bakedSmokeFade);

        // Subtle ambient occlusion on steep depth transitions
        col *= 1.0 - smoothstep(0.45, 1.0, vSteep) * 0.30;

        // --- REALISTIC HIGH-CAUDAL FALLING WATER & POOL (BLUE MASK) ---
        if (isLiquid > 0.02) {
          float flowRate = 1.2 + uLoad * 1.45;

          if (isWaterfall > 0.05) {
            // Dual-phase flow-map UV advection moves the real water texture downward smoothly
            float pA = fract(uTime * flowRate);
            float pB = fract(uTime * flowRate + 0.5);
            float blend = abs(2.0 * pA - 1.0);

            float flowDist = 0.034 + uLoad * 0.020;
            float turbAmp = 0.0028 + uLoad * 0.0028;
            float swayA = (vnoise(vec2(vUv.x * 46.0, vUv.y * 18.0 + uTime * (3.2 + uLoad * 3.0))) - 0.5) * turbAmp;
            float swayB = (vnoise(vec2(vUv.x * 46.0 + 7.1, vUv.y * 18.0 + uTime * (3.2 + uLoad * 3.0))) - 0.5) * turbAmp;

            vec2 uvA = vUv + vec2(swayA, pA * flowDist);
            vec2 uvB = vUv + vec2(swayB, pB * flowDist);

            vec3 advected = mix(sampleWaterSafe(uvA, baseCol), sampleWaterSafe(uvB, baseCol), blend);

            // Realistic aerated white foam ribbons & turbulence (thicker & faster at higher caudal)
            float speed1 = 4.6 + uLoad * 6.5;
            float speed2 = 7.4 + uLoad * 9.0;
            float ribbon1 = fbm(vec2(vUv.x * 78.0, vUv.y * 11.0 + uTime * speed1));
            float ribbon2 = vnoise(vec2(vUv.x * 130.0 + 4.3, vUv.y * 19.0 + uTime * speed2));
            float foamThresh = mix(0.48, 0.34, uLoad);
            float foam = smoothstep(foamThresh, 0.86, ribbon1 * 0.62 + ribbon2 * 0.45);
            float glint = pow(smoothstep(0.74, 0.98, ribbon2), 3.0);

            vec3 waterfallCol = advected
              + vec3(0.84, 0.98, 1.0) * foam * (0.20 + uLoad * 0.26)
              + vec3(1.0) * glint * (0.26 + uLoad * 0.22);

            col = mix(col, waterfallCol, isLiquid * isWaterfall);
          }

          if (isWaterfall < 0.95) {
            // Pool: outward radial advection + choppy ripples + aerated white splash foam
            vec2 cMain = vec2(0.45, 0.30);
            vec2 cLeft = vec2(0.37, 0.32);
            vec2 cRight = vec2(0.53, 0.31);

            vec2 dir = normalize((vUv - cMain) + vec2(0.0001));
            float pRate = 0.68 + uLoad * 0.72;
            float pA = fract(uTime * pRate);
            float pB = fract(uTime * pRate + 0.5);
            float blend = abs(2.0 * pA - 1.0);

            float radDist = 0.014 + uLoad * 0.010;
            vec3 poolAdv = mix(
              sampleWaterSafe(vUv - dir * pA * radDist, baseCol),
              sampleWaterSafe(vUv - dir * pB * radDist, baseCol),
              blend
            );

            float dMain = length((vUv - cMain) * vec2(1.0, 1.55));
            float dLeft = length((vUv - cLeft) * vec2(1.0, 1.55));
            float dRight = length((vUv - cRight) * vec2(1.0, 1.55));

            float rMain = 0.5 + 0.5 * sin(dMain * 115.0 - uTime * (5.5 + uLoad * 6.0));
            float rLeft = 0.5 + 0.5 * sin(dLeft * 135.0 - uTime * (4.9 + uLoad * 5.0));
            float rRight = 0.5 + 0.5 * sin(dRight * 135.0 - uTime * (5.1 + uLoad * 5.0));
            float ripples = rMain * exp(-dMain * 7.2) + rLeft * exp(-dLeft * 10.0) + rRight * exp(-dRight * 10.0);

            // Expanding frothy white foam at the 3 splash bases as caudal increases
            float foamRadius = mix(26.0, 16.0, uLoad);
            float foamNoise = 0.55 + 0.45 * fbm(vUv * 72.0 - vec2(0.0, uTime * (3.0 + uLoad * 3.0)));
            float splashFoam = (exp(-dMain * foamRadius) + exp(-dLeft * (foamRadius + 8.0)) + exp(-dRight * (foamRadius + 8.0))) * foamNoise;

            float caustic = fbm(vec2(vUv.x * 38.0 + uTime * 0.35, vUv.y * 46.0 - uTime * 0.42));

            vec3 poolCol = poolAdv
              + vec3(0.45, 0.96, 1.0) * (ripples * (0.22 + uLoad * 0.16) + smoothstep(0.48, 0.84, caustic) * 0.14)
              + vec3(0.92, 0.99, 1.0) * splashFoam * (0.34 + uLoad * 0.42);

            col = mix(col, poolCol, isLiquid * (1.0 - isWaterfall));
          }
        }

        // --- LIVING GPU FURNACE, BLINKING SERVER RACK LEDS & SMARTPHONES (RED MASK) ---
        if (isHeat > 0.02) {
          float isPhone = 1.0 - smoothstep(0.37, 0.44, vUv.y);

          // Exact spatial bounds for the side server rack LED columns (keeps center head furnace 100% pure orange!)
          float rightRack = step(0.615, vUv.x) * step(vUv.x, 0.74) * step(0.45, vUv.y) * step(vUv.y, 0.84);
          float leftRack = step(0.39, vUv.x) * step(vUv.x, 0.445) * step(0.52, vUv.y) * step(vUv.y, 0.76);
          float isServerLed = clamp(rightRack + leftRack, 0.0, 1.0) * (1.0 - isPhone);
          float isFurnace = (1.0 - isPhone) * (1.0 - isServerLed);

          // 1) Tiny smartphones in the crowd
          float phoneFlicker = 0.5 + 0.5 * sin(uTime * (5.0 + uLoad * 9.0) + vUv.x * 41.0 + vUv.y * 33.0);
          vec3 phoneGlow = vec3(0.65, 0.97, 1.0) * (0.25 + phoneFlicker * 0.30 + uLoad * 0.45);

          // 2) Internal burning GPU furnace (pure fiery orange/amber, zero green artifacts)
          float gpuPulse = 0.5 + 0.5 * sin(uTime * (4.0 + uLoad * 8.0) + vUv.y * 24.0);
          vec3 gpuGlow = vec3(1.0, 0.38, 0.08) * (0.14 + gpuPulse * 0.16 + uLoad * 0.42);

          // 3) Server rack activity LEDs: crisp independent blinking preserving tiny LED shapes
          vec2 ledCell = floor(vUv * 260.0);
          float ledId = hash21(ledCell);
          float blinkHz = 2.2 + ledId * 5.0 + uLoad * 12.0;
          float tick = floor(uTime * blinkHz + ledId * 37.0);
          float rndState = hash21(ledCell + vec2(tick * 0.13, tick * 0.29));
          float duty = mix(0.45, 0.80, uLoad);
          float ledOn = step(1.0 - duty, rndState);

          // Bright data-center green/cyan LEDs with occasional amber activity spikes under load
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
  resize();
  loaderEl.classList.add('hidden');
}

// --- Realistic Volumetric 3D Smoke (Plain BufferGeometry Quad Batch — 100% bulletproof on mobile) ---
function buildVolumetricSmoke() {
  const count = isMobile ? 90 : 120;

  const positions = new Float32Array(count * 4 * 3);
  const corners = new Float32Array(count * 4 * 2);
  const uvs = new Float32Array(count * 4 * 2);
  const meta = new Float32Array(count * 4 * 4);
  const indices = new Uint16Array(count * 6);

  const emitters = [
    // Chimneys (left stacks, left chiller fans, right stacks)
    { x: -0.44, y:  0.07, z:  0.14, spread: 0.040, type: 0.0 },
    { x: -0.54, y: -0.04, z:  0.16, spread: 0.050, type: 0.0 },
    { x:  0.56, y:  0.05, z:  0.14, spread: 0.040, type: 0.0 },
    // Giant GPU head vents & cracked burning skull
    { x:  0.10, y:  0.70, z:  0.16, spread: 0.075, type: 1.0 },
    { x:  0.09, y:  0.55, z:  0.18, spread: 0.060, type: 1.0 },
    { x:  0.30, y:  0.48, z:  0.14, spread: 0.055, type: 1.0 },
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
    uTime: { value: 0 },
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
      uniform float uTime;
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

        float rate = (0.16 + uLoad * 0.24) * speed;
        float life = fract(phase + uTime * rate);

        vec3 center = position;
        float riseH = (isHead > 0.5 ? 0.36 : 0.44) * (1.0 + uLoad * 0.75);
        center.y += life * riseH;

        float drift = (0.055 + uLoad * 0.06) * life;
        center.x += drift + sin(uTime * 1.15 + seed + life * 4.0) * (0.025 + life * 0.045);
        center.z += cos(uTime * 0.95 + seed * 1.3 + life * 3.2) * (0.015 + life * 0.025);

        float quadSize = (0.14 + life * 0.28) * (0.92 + uLoad * 0.55);

        vec4 mvCenter = modelViewMatrix * vec4(center, 1.0);
        mvCenter.xy += aCorner * quadSize;
        gl_Position = projectionMatrix * mvCenter;

        vUv = uv;
        vLife = life;
        vType = isHead;
        vAngle = seed + life * (seed > 3.14 ? 1.0 : -1.0);
        vSeed = seed;
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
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
        for (int i = 0; i < 3; i++) {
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

        float cloud = fbm(rc * 2.2 + vec2(vSeed, vSeed * 0.7));
        float radial = smoothstep(1.0, 0.14, r);
        float shape = smoothstep(0.14, 0.68, cloud * radial * 1.65);

        float envelope = smoothstep(0.0, 0.14, vLife) * (1.0 - smoothstep(0.42, 1.0, vLife));

        float density = vType > 0.5 ? (0.34 + uLoad * 0.48) : (0.46 + uLoad * 0.42);
        float alpha = clamp(shape * envelope * density, 0.0, 0.78);
        if (alpha < 0.01) discard;

        vec3 chimneyCol = mix(vec3(0.76, 0.80, 0.86), vec3(0.42, 0.46, 0.52), vLife);
        vec3 headWarm = mix(vec3(1.0, 0.52, 0.20), vec3(0.52, 0.52, 0.56), smoothstep(0.0, 0.58, vLife));
        vec3 col = vType > 0.5 ? mix(chimneyCol, headWarm, 0.35 + uLoad * 0.55) : chimneyCol;

        gl_FragColor = vec4(col, alpha);
      }
    `,
  });

  const smokeMesh = new THREE.Mesh(geo, mat);
  smokeMesh.frustumCulled = false;
  smokeMesh.renderOrder = 10;
  dioramaGroup.add(smokeMesh);
}

// --- Falling Water Droplets Rushing Down the Streams (Scales with Caudal) ---
function buildFallingDrops() {
  const count = isMobile ? 160 : 240;
  const startPos = new Float32Array(count * 3);
  const fallInfo = new Float32Array(count * 3);

  const streams = [
    { x: -0.05, yTop: 0.14, z: 0.08, h: 0.52, w: 0.058 },
    { x: -0.15, yTop: 0.27, z: 0.06, h: 0.36, w: 0.026 },
    { x:  0.07, yTop: 0.24, z: 0.06, h: 0.36, w: 0.026 },
    { x: -0.21, yTop: -0.07, z: 0.05, h: 0.27, w: 0.032 },
    { x:  0.06, yTop: -0.11, z: 0.05, h: 0.25, w: 0.032 },
  ];

  for (let i = 0; i < count; i++) {
    const s = streams[i % streams.length];
    startPos[i * 3] = s.x + (Math.random() - 0.5) * s.w;
    startPos[i * 3 + 1] = s.yTop;
    startPos[i * 3 + 2] = s.z + (Math.random() - 0.5) * 0.025;

    fallInfo[i * 3] = Math.random();
    fallInfo[i * 3 + 1] = 0.85 + Math.random() * 0.85;
    fallInfo[i * 3 + 2] = s.h;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(startPos, 3));
  geo.setAttribute('aFall', new THREE.BufferAttribute(fallInfo, 3));

  dropUniforms = {
    uTime: { value: 0 },
    uLoad: { value: 0 },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms: dropUniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aFall;
      uniform float uTime;
      uniform float uLoad;
      varying float vAlpha;

      void main() {
        float life = fract(aFall.x + uTime * aFall.y * (1.2 + uLoad * 1.35));
        vec3 p = position;
        p.y -= (life * 0.42 + life * life * 0.58) * aFall.z;
        p.x -= life * 0.02;

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (3.4 + uLoad * 2.2) * (3.2 / max(-mv.z, 0.5));
        vAlpha = sin(life * 3.14159) * (0.44 + uLoad * 0.40);
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
      varying float vAlpha;
      void main() {
        vec2 c = (gl_PointCoord - 0.5) * vec2(2.8, 1.35);
        float r2 = dot(c, c);
        if (r2 > 1.0) discard;
        gl_FragColor = vec4(0.86, 0.99, 1.0, exp(-2.4 * r2) * vAlpha);
      }
    `,
  });

  dioramaGroup.add(new THREE.Points(geo, mat));
}

// --- Realistic Parabolic Waterfall Splashes (Much More Vigorous at High Caudal) ---
function buildWaterSplashes() {
  const count = isMobile ? 220 : 320;
  const pos = new Float32Array(count * 3);
  const vel = new Float32Array(count * 3);
  const seeds = new Float32Array(count * 3); // x: phase, y: speed, z: extra-caudal-only threshold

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
    // Half the splashes appear progressively as compute/caudal ramps up!
    seeds[i * 3 + 2] = i < count * 0.45 ? 0.0 : Math.random() * 0.75;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aVel', new THREE.BufferAttribute(vel, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 3));

  splashUniforms = {
    uTime: { value: 0 },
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
      uniform float uTime;
      uniform float uLoad;
      varying float vAlpha;

      void main() {
        float active = smoothstep(aSeed.z - 0.1, aSeed.z + 0.25, uLoad + 0.08);
        float life = fract(aSeed.x + uTime * aSeed.y * (1.0 + uLoad * 0.95));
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
      precision mediump float;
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
    uTime: { value: 0 },
    uLoad: { value: 0 },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms: mistUniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aMeta;
      uniform float uTime;
      uniform float uLoad;
      varying float vAlpha;

      void main() {
        float life = fract(aMeta.x + uTime * aMeta.y * (0.35 + uLoad * 0.45));
        vec3 p = position;
        p.y += life * (0.11 + uLoad * 0.10);
        p.x += sin(uTime * 1.4 + aMeta.z) * 0.035 * life;

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (28.0 + uLoad * 18.0) * (0.7 + life * 0.8) * (3.2 / max(-mv.z, 0.5));
        vAlpha = sin(life * 3.14159) * (0.09 + uLoad * 0.14);
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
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
    uTime: { value: 0 },
    uLoad: { value: 0 },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms: emberUniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec2 aSeed;
      uniform float uTime;
      uniform float uLoad;
      varying float vAlpha;

      void main() {
        float life = fract(aSeed.x + uTime * aSeed.y * (0.18 + uLoad * 0.42));
        vec3 p = position;
        p.y += life * (0.32 + uLoad * 0.36);
        p.x += sin(uTime * 2.5 + aSeed.x * 28.0) * 0.045;

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (2.8 + uLoad * 1.4) * (3.2 / max(-mv.z, 0.5));
        vAlpha = sin(life * 3.14159) * (0.18 + uLoad * 0.72);
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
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

// --- Resize ---
function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const dpr = Math.min(window.devicePixelRatio, 2);

  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();

  const fitAspect = Math.min(camera.aspect, 1.0);
  state.baseCamZ = 2.78 / Math.max(fitAspect, 0.62);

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
const MIN_ZOOM = 0.78;
const MAX_ZOOM = 2.6;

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

// --- Compute Action (+ FREE COMPUTE): Ramps up caudal, splashes & chimney/head smoke ---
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
    hudTop.classList.add('auto-hidden');
    hudBottom.classList.add('auto-hidden');
  }

  let desiredYaw, desiredPitch, desiredZoom;

  if (state.autoMode) {
    // Seamless 15-second cinematic loop for mobile video capture
    state.autoPhase += dt;
    const cycle = (state.autoPhase % 15.0) / 15.0;

    desiredYaw = Math.sin(cycle * Math.PI * 2.0) * THREE.MathUtils.degToRad(7.5);
    desiredPitch = Math.sin(cycle * Math.PI * 4.0) * THREE.MathUtils.degToRad(3.0);

    const zoomWave = Math.sin(Math.max(0, Math.min(1, (cycle - 0.30) / 0.58)) * Math.PI);
    desiredZoom = 1.0 + zoomWave * 0.32;

    // Smoothly ramp compute load up (more water caudal + thick smoke from chimneys & head) and cool down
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
      // Gradual cooldown over ~7 seconds so you enjoy the heavy flow & smoke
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
    meshUniforms.uLoad.value = state.load;
    meshUniforms.uFaceIndex.value = state.activeFaceIndex;
  }
  if (smokeUniforms) {
    smokeUniforms.uTime.value = t;
    smokeUniforms.uLoad.value = state.load;
  }
  if (dropUniforms) {
    dropUniforms.uTime.value = t;
    dropUniforms.uLoad.value = state.load;
  }
  if (splashUniforms) {
    splashUniforms.uTime.value = t;
    splashUniforms.uLoad.value = state.load;
  }
  if (mistUniforms) {
    mistUniforms.uTime.value = t;
    mistUniforms.uLoad.value = state.load;
  }
  if (emberUniforms) {
    emberUniforms.uTime.value = t;
    emberUniforms.uLoad.value = state.load;
  }

  postUniforms.uTime.value = t;
  postUniforms.uGlitch.value = state.glitch;

  burnReadout.textContent = `${state.kwh.toFixed(1)} kWh`;
  const highLoad = state.load > 0.35;
  heatDot.classList.toggle('hot', highLoad);
  btnCompute.classList.toggle('burning', highLoad);
  tierLabel.textContent = highLoad ? `MAX FLOW · $0.00` : 'FREE TIER · $0.00';

  renderer.setRenderTarget(renderTarget);
  renderer.render(scene, camera);

  renderer.setRenderTarget(null);
  renderer.render(postScene, postCamera);
}

buildDiorama().then(() => {
  animate();
});
