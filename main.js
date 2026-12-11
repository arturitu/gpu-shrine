import * as THREE from 'three';

const VERSION = '3';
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
const IDLE_AUTO_DELAY = 3.5; // Seconds of no touch before cinematic auto-capture mode begins

// --- State ---
const state = {
  pixelMode: true,
  heat: 0.0,
  targetHeat: 0.0,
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
  lastInteraction: -10, // Start ready to enter auto mode quickly if untouched
  autoMode: false,
  autoPhase: 0,
  // Facial animation weights
  blinkWeight: 0,
  lookDownWeight: 0,
  overloadWeight: 0,
  nextBlinkAt: 2.2,
  blinkTimer: -1,
  doubleBlink: false,
  nextLookAt: 4.5,
  lookHoldUntil: 0,
};

// --- DOM ---
const canvas = document.getElementById('canvas');
const loaderEl = document.getElementById('loader');
const hudTop = document.getElementById('hud-top');
const hudBottom = document.getElementById('hud-bottom');
const btnCompute = document.getElementById('btn-compute');
const btnPixel = document.getElementById('btn-pixel');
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

// Offscreen render target (2x supersampled in Pixel mode)
const renderTarget = new THREE.WebGLRenderTarget(640, 640, {
  minFilter: THREE.LinearFilter,
  magFilter: THREE.LinearFilter,
  format: THREE.RGBAFormat,
  depthBuffer: true,
});

// Fullscreen post-processing scene
const postScene = new THREE.Scene();
const postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

const postUniforms = {
  tDiffuse: { value: renderTarget.texture },
  uArtRes: { value: new THREE.Vector2(320, 320) },
  uTexel: { value: new THREE.Vector2(1 / 640, 1 / 640) },
  uTime: { value: 0 },
  uPixelMode: { value: 1.0 },
  uHeat: { value: 0.0 },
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
    uniform vec2 uArtRes;
    uniform vec2 uTexel;
    uniform float uTime;
    uniform float uPixelMode;
    uniform float uHeat;
    uniform float uGlitch;
    varying vec2 vUv;

    float bayer4(vec2 p) {
      vec2 f = mod(floor(p), 4.0);
      int idx = int(f.x) + int(f.y) * 4;
      if (idx == 0) return 0.0 / 16.0;
      if (idx == 1) return 8.0 / 16.0;
      if (idx == 2) return 2.0 / 16.0;
      if (idx == 3) return 10.0 / 16.0;
      if (idx == 4) return 12.0 / 16.0;
      if (idx == 5) return 4.0 / 16.0;
      if (idx == 6) return 14.0 / 16.0;
      if (idx == 7) return 6.0 / 16.0;
      if (idx == 8) return 3.0 / 16.0;
      if (idx == 9) return 11.0 / 16.0;
      if (idx == 10) return 1.0 / 16.0;
      if (idx == 11) return 9.0 / 16.0;
      if (idx == 12) return 15.0 / 16.0;
      if (idx == 13) return 7.0 / 16.0;
      if (idx == 14) return 13.0 / 16.0;
      return 5.0 / 16.0;
    }

    float hash11(float p) {
      return fract(sin(p * 127.1) * 43758.5453123);
    }

    vec3 sampleClean(vec2 uv) {
      if (uPixelMode > 0.5) {
        vec2 cell = (floor(uv * uArtRes) + 0.5) / uArtRes;
        vec2 o = uTexel * 0.5;
        vec3 s0 = texture2D(tDiffuse, cell + vec2(-o.x, -o.y)).rgb;
        vec3 s1 = texture2D(tDiffuse, cell + vec2( o.x, -o.y)).rgb;
        vec3 s2 = texture2D(tDiffuse, cell + vec2(-o.x,  o.y)).rgb;
        vec3 s3 = texture2D(tDiffuse, cell + vec2( o.x,  o.y)).rgb;
        return (s0 + s1 + s2 + s3) * 0.25;
      }
      return texture2D(tDiffuse, uv).rgb;
    }

    void main() {
      vec2 uv = vUv;

      // Thermal-throttle horizontal glitch burst
      if (uGlitch > 0.01) {
        float row = floor(uv.y * 44.0);
        float rnd = hash11(row + floor(uTime * 18.0));
        if (rnd > 0.78) {
          uv.x += (rnd - 0.89) * 0.14 * uGlitch;
        }
      }

      vec3 col = sampleClean(uv);

      // Subtle chromatic aberration on overload/glitch
      float ca = (0.0009 * uHeat + 0.0045 * uGlitch);
      if (ca > 0.0005) {
        col.r = sampleClean(uv + vec2(ca, 0.0)).r;
        col.b = sampleClean(uv - vec2(ca, 0.0)).b;
      }

      // Clean pixel-art palette quantization with gentle Bayer dithering
      if (uPixelMode > 0.5) {
        float dither = (bayer4(uv * uArtRes) - 0.5) * 0.030;
        float levels = mix(24.0, 16.0, uHeat * 0.4);
        col = floor(clamp(col + dither, 0.0, 1.0) * levels + 0.5) / levels;
      }

      // Subtle vignette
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

// Smooth depth while keeping thin structures (pylons/wires) intact and removing JPEG noise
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

  // Fill thin visible elements (like pylon wires) that have near-zero depth from nearby depth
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

  // Gentle edge-preserving bilateral smooth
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

  // Build continuous solid mesh (NO ugly black tears behind waterfalls!)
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

      // Measure local depth cliff steepness for subtle ambient occlusion instead of tearing holes
      const dR = x < MESH_RES - 1 ? depth[idx + 1] : d;
      const dL = x > 0 ? depth[idx - 1] : d;
      const dD = y < MESH_RES - 1 ? depth[idx + MESH_RES] : d;
      const dU = y > 0 ? depth[idx - MESH_RES] : d;
      steepness[idx] = Math.min(1.0, (Math.abs(d - dR) + Math.abs(d - dL) + Math.abs(d - dD) + Math.abs(d - dU)) * 2.4);

      // Collect floating steam splats from upper green mask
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

  // Emit all triangles belonging to the diorama (only skip pure empty pitch-black background)
  const indices = [];
  for (let y = 0; y < MESH_RES - 1; y++) {
    for (let x = 0; x < MESH_RES - 1; x++) {
      const a = y * MESH_RES + x;
      const b = a + 1;
      const c = a + MESH_RES;
      const dIdx = c + 1;

      if (visible[a] && visible[b] && visible[c]) {
        indices.push(a, c, b);
      }
      if (visible[b] && visible[c] && visible[dIdx]) {
        indices.push(b, c, dIdx);
      }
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
    uHeat: { value: 0 },
    uBlink: { value: 0 },
    uLookDown: { value: 0 },
    uOverload: { value: 0 },
  };

  const meshMat = new THREE.ShaderMaterial({
    uniforms: meshUniforms,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec3 aMask;
      attribute float aSteep;
      uniform float uTime;
      uniform float uHeat;

      varying vec2 vUv;
      varying float vSteep;

      void main() {
        vec3 pos = position;
        float t = uTime;

        float isHeat = smoothstep(0.35, 0.7, aMask.r) * (1.0 - smoothstep(0.3, 0.6, aMask.b));
        float isWind = smoothstep(0.35, 0.7, aMask.g);
        float isLiquid = smoothstep(0.35, 0.7, aMask.b);

        // BLUE MASK: Waterfall & pool micro-displacement
        if (isLiquid > 0.05) {
          float isWaterfall = smoothstep(0.33, 0.42, uv.y);
          float speed = 6.0 + uHeat * 8.0;
          pos.z += sin(uv.y * 65.0 + t * speed + uv.x * 20.0) * 0.006 * isWaterfall * isLiquid;

          float poolDist = length(uv - vec2(0.45, 0.30));
          pos.y += sin(poolDist * 95.0 - t * (4.2 + uHeat * 4.5)) * 0.0035 * (1.0 - isWaterfall) * isLiquid;
        }

        // GREEN MASK (bottom roots & cables): gentle breeze sway
        if (isWind > 0.05) {
          float isRoots = 1.0 - smoothstep(0.42, 0.50, uv.y);
          pos.x += sin(t * 2.1 + pos.x * 6.0) * 0.012 * isRoots * isWind;
          pos.z += cos(t * 1.7 + pos.x * 5.0) * 0.007 * isRoots * isWind;
        }

        // RED MASK: thermal vibration on burning GPU cores
        if (isHeat > 0.05 && uHeat > 0.15) {
          pos.z += sin(t * 34.0 + pos.y * 85.0) * 0.004 * uHeat * isHeat;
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
      uniform float uHeat;
      uniform float uBlink;
      uniform float uLookDown;
      uniform float uOverload;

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

      void main() {
        vec3 m = texture2D(tMask, vUv).rgb;
        float isHeat = smoothstep(0.32, 0.68, m.r) * (1.0 - smoothstep(0.3, 0.6, m.b));
        float isLiquid = smoothstep(0.32, 0.68, m.b);
        float isWaterfall = smoothstep(0.335, 0.39, vUv.y);

        // Subtle animated UV flow inside the falling water streams
        vec2 sampleUv = vUv;
        if (isLiquid > 0.1 && isWaterfall > 0.1) {
          float flowT = uTime * (1.8 + uHeat * 2.2);
          float turb = (vnoise(vec2(vUv.x * 48.0, vUv.y * 18.0 + flowT * 2.6)) - 0.5) * 0.0045;
          sampleUv.x += turb * isLiquid * isWaterfall;
        }

        // Base color + smooth 4-frame facial expression blending
        vec3 col = texture2D(tAlbedo, sampleUv).rgb;

        // Mask around the mascot face + cracked head furnace so expressions stay razor clean
        vec2 faceD = (vUv - vec2(0.51, 0.69)) / vec2(0.145, 0.175);
        float faceRegion = 1.0 - smoothstep(0.75, 1.15, length(faceD));

        if (faceRegion > 0.01) {
          vec3 faceCol = col;
          if (uLookDown > 0.01) {
            faceCol = mix(faceCol, texture2D(tLookDown, sampleUv).rgb, uLookDown);
          }
          if (uOverload > 0.01) {
            faceCol = mix(faceCol, texture2D(tOverload, sampleUv).rgb, uOverload);
          }
          if (uBlink > 0.01) {
            // Blink cleanly overrides eyes even during subtle glances
            faceCol = mix(faceCol, texture2D(tBlink, sampleUv).rgb, uBlink * (1.0 - uOverload * 0.75));
          }
          col = mix(col, faceCol, faceRegion);
        }

        vec3 N = normalize(texture2D(tNormals, vUv).rgb * 2.0 - 1.0);

        // Subtle ambient occlusion on stretched depth cliffs so transitions look naturally shaded
        col *= 1.0 - smoothstep(0.45, 1.0, vSteep) * 0.32;

        // --- REALISTIC FALLING WATER & GLOWING POOL (BLUE MASK) ---
        if (isLiquid > 0.02) {
          float speed = 2.4 + uHeat * 3.0;

          // 1) Falling streams: dual-layer stretched downward foam streaks + sparkles
          vec2 uvFall1 = vec2(vUv.x * 58.0, vUv.y * 14.0 + uTime * speed * 1.45);
          vec2 uvFall2 = vec2(vUv.x * 92.0 + 3.7, vUv.y * 22.0 + uTime * speed * 2.25);
          float streak1 = fbm(uvFall1);
          float streak2 = vnoise(uvFall2);
          float foam = smoothstep(0.42, 0.84, streak1 * 0.68 + streak2 * 0.45);
          float glint = pow(smoothstep(0.62, 0.96, streak2), 3.0);

          vec3 fallAdd = mix(vec3(0.15, 0.85, 1.0), vec3(0.88, 0.99, 1.0), foam) * (0.14 + foam * 0.42)
                       + vec3(0.95, 1.0, 1.0) * glint * 0.38;

          // 2) Pool surface: concentric ripples from the 3 waterfall impact points + caustics
          float dMain = length((vUv - vec2(0.45, 0.30)) * vec2(1.0, 1.55));
          float dLeft = length((vUv - vec2(0.37, 0.32)) * vec2(1.0, 1.55));
          float dRight = length((vUv - vec2(0.53, 0.31)) * vec2(1.0, 1.55));

          float rMain = 0.5 + 0.5 * sin(dMain * 115.0 - uTime * (5.2 + uHeat * 4.0));
          float rLeft = 0.5 + 0.5 * sin(dLeft * 130.0 - uTime * (4.6 + uHeat * 3.5));
          float rRight = 0.5 + 0.5 * sin(dRight * 130.0 - uTime * (4.8 + uHeat * 3.5));
          float ripple = (rMain * exp(-dMain * 8.0) + rLeft * exp(-dLeft * 11.0) + rRight * exp(-dRight * 11.0));

          float caustic = fbm(vec2(vUv.x * 38.0 + uTime * 0.35, vUv.y * 46.0 - uTime * 0.45));
          vec3 poolAdd = vec3(0.28, 0.94, 1.0) * (ripple * 0.32 + smoothstep(0.45, 0.82, caustic) * 0.20);

          col += mix(poolAdd, fallAdd, isWaterfall) * isLiquid * (1.0 + uHeat * 0.35);
        }

        // --- BURNING GPU CORES, LEDS & TINY PHONE SCREENS (RED MASK) ---
        if (isHeat > 0.02) {
          float isPhone = 1.0 - smoothstep(0.36, 0.44, vUv.y);
          float pulse = 0.5 + 0.5 * sin(uTime * (4.8 + uHeat * 12.0) + vUv.y * 28.0 + vUv.x * 19.0);
          vec3 furnace = mix(vec3(1.0, 0.30, 0.04), vec3(1.0, 0.86, 0.38), uHeat * pulse);
          vec3 phoneGlow = vec3(0.55, 0.96, 1.0) * (0.45 + 0.55 * pulse);
          vec3 emissive = mix(furnace, phoneGlow, isPhone);
          col += emissive * (0.18 + uHeat * 0.85) * isHeat;
        }

        // Subtle heat rim glow on 3D normals when overheating
        if (uHeat > 0.12) {
          float rim = pow(1.0 - max(N.z, 0.0), 2.3);
          col += vec3(1.0, 0.28, 0.06) * rim * uHeat * 0.40;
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
      uHeat: { value: 0 },
      uSize: { value: 14.0 },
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
        uniform float uHeat;
        uniform float uSize;
        varying vec3 vColor;
        varying float vAlpha;

        void main() {
          vec3 p = position;
          float cycle = fract(aSeed.x + uTime * aSeed.y * (0.20 + uHeat * 0.36));
          p.y += cycle * 0.14;
          p.x += sin(uTime * 1.6 + aSeed.x * 18.0) * 0.025;
          p.z += cos(uTime * 1.3 + aSeed.x * 14.0) * 0.018;

          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = uSize * (0.75 + cycle * 0.85) * (3.2 / max(-mv.z, 0.5));

          vColor = mix(aColor, vec3(1.0, 0.62, 0.40), uHeat * 0.35);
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

  buildWaterSplashes();
  buildParticles();
  resize();
  loaderEl.classList.add('hidden');
}

// --- Realistic Waterfall Splash & Spray Droplets at the 3 Impact Points ---
function buildWaterSplashes() {
  const count = isMobile ? 160 : 240;
  const pos = new Float32Array(count * 3);
  const vel = new Float32Array(count * 3);
  const seeds = new Float32Array(count * 2);

  // Impact zones in diorama local space (matching the 3 waterfall hits in albedo.jpg)
  const sources = [
    { x: -0.09, y: -0.37, z: 0.06, spread: 0.075 }, // Main mouth waterfall -> pool
    { x: -0.22, y: -0.34, z: 0.04, spread: 0.05 },  // Left eye cascade -> pool
    { x:  0.06, y: -0.36, z: 0.05, spread: 0.05 },  // Right eye cascade -> pool
    { x: -0.18, y: -0.08, z: 0.02, spread: 0.035 }, // Left platform ledge splash
    { x:  0.09, y: -0.12, z: 0.02, spread: 0.035 }, // Right platform ledge splash
  ];

  for (let i = 0; i < count; i++) {
    const src = sources[i % sources.length];
    pos[i * 3] = src.x + (Math.random() - 0.5) * src.spread;
    pos[i * 3 + 1] = src.y + (Math.random() - 0.5) * 0.02;
    pos[i * 3 + 2] = src.z + (Math.random() - 0.5) * 0.04;

    const angle = Math.random() * Math.PI * 2;
    const radial = 0.03 + Math.random() * 0.08;
    vel[i * 3] = Math.cos(angle) * radial;
    vel[i * 3 + 1] = 0.08 + Math.random() * 0.14; // Upward bounce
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
    uHeat: { value: 0 },
    uSize: { value: 4.5 },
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
      uniform float uHeat;
      uniform float uSize;
      varying float vAlpha;

      void main() {
        float life = fract(aSeed.x + uTime * aSeed.y * (0.95 + uHeat * 0.75));
        vec3 p = position;
        // Parabolic water droplet arc (up then gravity down)
        p.x += aVel.x * life;
        p.y += aVel.y * life - 0.18 * life * life;
        p.z += aVel.z * life;

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = uSize * (1.15 - life * 0.55) * (3.2 / max(-mv.z, 0.5));
        vAlpha = sin(life * 3.14159) * (0.65 + uHeat * 0.25);
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
      varying float vAlpha;
      void main() {
        vec2 c = gl_PointCoord * 2.0 - 1.0;
        float r2 = dot(c, c);
        if (r2 > 1.0) discard;
        float soft = exp(-2.5 * r2);
        gl_FragColor = vec4(0.75, 0.98, 1.0, soft * vAlpha);
      }
    `,
  });

  dioramaGroup.add(new THREE.Points(geo, mat));
}

// --- Atmospheric 3D Particles (GPU Embers & Floating Mist) ---
function buildParticles() {
  const count = isMobile ? 160 : 220;
  const pos = new Float32Array(count * 3);
  const seeds = new Float32Array(count * 3);

  for (let i = 0; i < count; i++) {
    const isToken = i % 3 === 0 ? 1.0 : 0.0;
    if (isToken > 0.5) {
      pos[i * 3] = (Math.random() - 0.5) * 0.55 - 0.05;
      pos[i * 3 + 1] = -0.45 + Math.random() * 0.55;
      pos[i * 3 + 2] = 0.05 + Math.random() * 0.18;
    } else {
      pos[i * 3] = (Math.random() - 0.5) * 0.65 + 0.06;
      pos[i * 3 + 1] = 0.12 + Math.random() * 0.72;
      pos[i * 3 + 2] = -0.05 + Math.random() * 0.22;
    }
    seeds[i * 3] = Math.random();
    seeds[i * 3 + 1] = 0.5 + Math.random() * 1.0;
    seeds[i * 3 + 2] = isToken;
  }

  const pGeo = new THREE.BufferGeometry();
  pGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  pGeo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 3));

  particleUniforms = {
    uTime: { value: 0 },
    uHeat: { value: 0 },
    uSize: { value: 4.0 },
  };

  const pMat = new THREE.ShaderMaterial({
    uniforms: particleUniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aSeed;
      uniform float uTime;
      uniform float uHeat;
      uniform float uSize;
      varying float vType;
      varying float vAlpha;

      void main() {
        vec3 p = position;
        float phase = aSeed.x;
        float speed = aSeed.y;
        float isToken = aSeed.z;
        vType = isToken;

        float cycle = fract(phase + uTime * speed * (0.15 + uHeat * 0.30));
        if (isToken > 0.5) {
          p.y += cycle * 0.35;
          p.x += sin(uTime * 2.0 + phase * 25.0) * 0.03;
          vAlpha = sin(cycle * 3.14159) * (0.45 + uHeat * 0.35);
        } else {
          p.y += cycle * (0.48 + uHeat * 0.48);
          p.x += cos(uTime * 2.6 + phase * 31.0) * 0.055;
          vAlpha = sin(cycle * 3.14159) * (0.26 + uHeat * 0.74);
        }

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = uSize * (isToken > 0.5 ? 0.85 : 1.1) * (3.2 / max(-mv.z, 0.5));
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
      varying float vType;
      varying float vAlpha;
      void main() {
        vec2 c = gl_PointCoord * 2.0 - 1.0;
        if (dot(c, c) > 1.0) discard;
        vec3 col = vType > 0.5 ? vec3(0.45, 0.95, 1.0) : vec3(1.0, 0.46, 0.14);
        gl_FragColor = vec4(col, vAlpha);
      }
    `,
  });

  dioramaGroup.add(new THREE.Points(pGeo, pMat));
}

// --- Resize ---
function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();

  const fitAspect = Math.min(camera.aspect, 1.0);
  state.baseCamZ = 3.45 / Math.max(fitAspect, 0.56);

  const artShort = isMobile ? 270 : 340;
  let artW, artH, rtW, rtH;
  if (state.pixelMode) {
    if (w < h) {
      artW = artShort;
      artH = Math.round((artShort * h) / w);
    } else {
      artH = artShort;
      artW = Math.round((artShort * w) / h);
    }
    rtW = artW * 2;
    rtH = artH * 2;
  } else {
    const dpr = Math.min(window.devicePixelRatio, 2);
    artW = Math.round(w * dpr);
    artH = Math.round(h * dpr);
    rtW = artW;
    rtH = artH;
  }

  renderTarget.setSize(rtW, rtH);
  postUniforms.uArtRes.value.set(artW, artH);
  postUniforms.uTexel.value.set(1 / rtW, 1 / rtH);

  if (steamUniforms) steamUniforms.uSize.value = state.pixelMode ? 16.0 : 25.0;
  if (splashUniforms) splashUniforms.uSize.value = state.pixelMode ? 4.8 : 5.6;
  if (particleUniforms) particleUniforms.uSize.value = state.pixelMode ? 4.0 : 4.8;
}

window.addEventListener('resize', resize);

// --- Touch, Pinch-to-Zoom & Mouse Controls (±9.5° sweet spot) ---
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

// Desktop wheel zoom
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

// Subtle mobile gyroscope parallax
window.addEventListener('deviceorientation', (e) => {
  if (e.gamma == null || e.beta == null) return;
  state.gyroYaw = THREE.MathUtils.clamp(THREE.MathUtils.degToRad(e.gamma * 0.18), -0.09, 0.09);
  state.gyroPitch = THREE.MathUtils.clamp(THREE.MathUtils.degToRad((e.beta - 45) * 0.14), -0.06, 0.06);
});

// --- UI Actions ---
function boostCompute(amount = 0.24) {
  markInteraction(clock.elapsedTime);
  state.targetHeat = Math.min(1.08, state.targetHeat + amount);
  state.kwh += 16.0 + Math.random() * 18.0;
  if (state.targetHeat >= 0.98) state.glitch = 1.0;
}

btnCompute.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  state.holdingCompute = true;
  boostCompute(0.2);
});
window.addEventListener('pointerup', () => {
  state.holdingCompute = false;
});
window.addEventListener('pointercancel', () => {
  state.holdingCompute = false;
});

btnPixel.addEventListener('click', () => {
  markInteraction(clock.elapsedTime);
  state.pixelMode = !state.pixelMode;
  btnPixel.classList.toggle('active', state.pixelMode);
  postUniforms.uPixelMode.value = state.pixelMode ? 1.0 : 0.0;
  resize();
});

// --- Facial Expression Controller (Natural Blinks, Downward Glances & Overload) ---
function updateExpressions(t, dt) {
  // Blink scheduler
  if (state.blinkTimer < 0 && t >= state.nextBlinkAt) {
    state.blinkTimer = 0;
    state.doubleBlink = Math.random() < 0.25;
  }

  let targetBlink = 0;
  if (state.blinkTimer >= 0) {
    state.blinkTimer += dt;
    const dur = 0.22;
    if (state.blinkTimer < dur) {
      targetBlink = Math.sin((state.blinkTimer / dur) * Math.PI);
    } else if (state.doubleBlink && state.blinkTimer < dur * 2.2) {
      const t2 = state.blinkTimer - dur * 1.2;
      targetBlink = t2 > 0 ? Math.sin((t2 / dur) * Math.PI) : 0;
    } else {
      state.blinkTimer = -1;
      state.nextBlinkAt = t + 2.4 + Math.random() * 3.4;
    }
  }
  state.blinkWeight += (targetBlink - state.blinkWeight) * Math.min(1.0, dt * 28.0);

  // Downward glance toward the kneeling crowd
  if (t >= state.nextLookAt) {
    state.lookHoldUntil = t + 2.2 + Math.random() * 2.0;
    state.nextLookAt = state.lookHoldUntil + 3.2 + Math.random() * 3.5;
  }
  const wantLookDown = t < state.lookHoldUntil && state.heat < 0.45 ? 1.0 : 0.0;
  state.lookDownWeight += (wantLookDown - state.lookDownWeight) * Math.min(1.0, dt * 4.5);

  // Overload manic expression ramps in smoothly with heat
  const wantOverload = THREE.MathUtils.smoothstep(state.heat, 0.35, 0.92);
  state.overloadWeight += (wantOverload - state.overloadWeight) * Math.min(1.0, dt * 5.0);
}

// --- Render Loop ---
const clock = new THREE.Clock();

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;

  // Enter cinematic Auto-Capture mode if untouched for IDLE_AUTO_DELAY seconds
  const idleFor = t - state.lastInteraction;
  if (!state.autoMode && !state.holdingCompute && activePointers.size === 0 && idleFor > IDLE_AUTO_DELAY) {
    state.autoMode = true;
    hudTop.classList.add('auto-hidden');
    hudBottom.classList.add('auto-hidden');
  }

  let desiredYaw, desiredPitch, desiredZoom;

  if (state.autoMode) {
    // Seamless 16-second cinematic loop tailored for mobile screen recording
    state.autoPhase += dt;
    const cycle = (state.autoPhase % 16.0) / 16.0; // 0..1

    // Smooth figure-8 parallax within sweet spot
    desiredYaw = Math.sin(cycle * Math.PI * 2.0) * THREE.MathUtils.degToRad(7.8);
    desiredPitch = Math.sin(cycle * Math.PI * 4.0) * THREE.MathUtils.degToRad(3.2);

    // Gentle zoom-in toward mascot face & waterfalls during the overload climax (cycle 0.42..0.82)
    const zoomWave = Math.sin(Math.max(0, Math.min(1, (cycle - 0.35) / 0.55)) * Math.PI);
    desiredZoom = 1.0 + zoomWave * 0.34;

    // Automatic heat build-up into maniacal overload & cooldown
    let autoHeat = 0.0;
    if (cycle > 0.42 && cycle < 0.76) {
      autoHeat = THREE.MathUtils.smoothstep(cycle, 0.42, 0.66);
    } else if (cycle >= 0.76 && cycle < 0.90) {
      autoHeat = 1.0 - THREE.MathUtils.smoothstep(cycle, 0.76, 0.90);
    }
    state.targetHeat = autoHeat;
    if (cycle > 0.65 && cycle < 0.69) {
      state.glitch = Math.max(state.glitch, 0.85);
    }
  } else {
    // Manual interactive mode
    if (state.holdingCompute) {
      state.targetHeat = Math.min(1.08, state.targetHeat + dt * 0.55);
      state.kwh += dt * 115.0;
      if (state.targetHeat >= 0.98) state.glitch = Math.max(state.glitch, 0.95);
    } else {
      state.targetHeat = Math.max(0.0, state.targetHeat - dt * 0.12);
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

  state.heat += (Math.min(state.targetHeat, 1.0) - state.heat) * Math.min(1.0, dt * 4.5);
  state.glitch = Math.max(0.0, state.glitch - dt * 1.6);
  state.kwh += dt * (0.8 + state.heat * 42.0);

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
    meshUniforms.uHeat.value = state.heat;
    meshUniforms.uBlink.value = state.blinkWeight;
    meshUniforms.uLookDown.value = state.lookDownWeight;
    meshUniforms.uOverload.value = state.overloadWeight;
  }
  if (steamUniforms) {
    steamUniforms.uTime.value = t;
    steamUniforms.uHeat.value = state.heat;
  }
  if (splashUniforms) {
    splashUniforms.uTime.value = t;
    splashUniforms.uHeat.value = state.heat;
  }
  if (particleUniforms) {
    particleUniforms.uTime.value = t;
    particleUniforms.uHeat.value = state.heat;
  }

  postUniforms.uTime.value = t;
  postUniforms.uHeat.value = state.heat;
  postUniforms.uGlitch.value = state.glitch;

  burnReadout.textContent = `${state.kwh.toFixed(1)} kWh`;
  const isHot = state.heat > 0.55;
  heatDot.classList.toggle('hot', isHot);
  btnCompute.classList.toggle('burning', state.heat > 0.45);
  if (state.glitch > 0.25) {
    tierLabel.textContent = 'THERMAL THROTTLE · $0.00';
  } else if (isHot) {
    tierLabel.textContent = `OVERCLOCK · ${Math.round(state.heat * 100)}%`;
  } else {
    tierLabel.textContent = 'FREE TIER · $0.00';
  }

  renderer.setRenderTarget(renderTarget);
  renderer.render(scene, camera);

  renderer.setRenderTarget(null);
  renderer.render(postScene, postCamera);
}

buildDiorama().then(() => {
  animate();
});
