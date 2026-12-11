import * as THREE from 'three';

const VERSION = '2';
const ASSETS = {
  albedo: `assets/albedo.jpg?v=${VERSION}`,
  depth: `assets/depth.jpg?v=${VERSION}`,
  normals: `assets/normals.jpg?v=${VERSION}`,
  mask: `assets/mask.jpg?v=${VERSION}`,
};

const isMobile = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
const MESH_RES = isMobile ? 260 : 340;
const DEPTH_SCALE = 0.58;

// --- State ---
const state = {
  pixelMode: true,
  thermalMode: false,
  audioEnabled: false,
  heat: 0.0,
  targetHeat: 0.0,
  kwh: 0.0,
  glitch: 0.0,
  holdingCompute: false,
  targetYaw: 0,
  targetPitch: 0,
  yaw: 0,
  pitch: 0,
  pointerX: 0.5,
  pointerY: 0.5,
  pointerActive: false,
  gyroYaw: 0,
  gyroPitch: 0,
};

// --- DOM ---
const canvas = document.getElementById('canvas');
const loaderEl = document.getElementById('loader');
const btnCompute = document.getElementById('btn-compute');
const btnPixel = document.getElementById('btn-pixel');
const btnThermal = document.getElementById('btn-thermal');
const btnSound = document.getElementById('btn-sound');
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
camera.position.set(0, 0, 3.45);

// Offscreen render target (2x supersampled in Pixel mode for clean art pixels)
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
  uThermal: { value: 0.0 },
  uHeat: { value: 0.0 },
  uGlitch: { value: 0.0 },
  uPointer: { value: new THREE.Vector2(0.5, 0.5) },
  uPointerActive: { value: 0.0 },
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
    uniform float uThermal;
    uniform float uHeat;
    uniform float uGlitch;
    uniform vec2 uPointer;
    uniform float uPointerActive;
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

    vec3 thermalRamp(float t) {
      vec3 c0 = vec3(0.03, 0.02, 0.12);
      vec3 c1 = vec3(0.35, 0.04, 0.45);
      vec3 c2 = vec3(0.92, 0.18, 0.10);
      vec3 c3 = vec3(1.00, 0.72, 0.12);
      vec3 c4 = vec3(1.00, 0.98, 0.88);
      if (t < 0.25) return mix(c0, c1, t * 4.0);
      if (t < 0.50) return mix(c1, c2, (t - 0.25) * 4.0);
      if (t < 0.78) return mix(c2, c3, (t - 0.50) / 0.28);
      return mix(c3, c4, (t - 0.78) / 0.22);
    }

    float hash11(float p) {
      return fract(sin(p * 127.1) * 43758.5453123);
    }

    vec3 sampleClean(vec2 uv) {
      if (uPixelMode > 0.5) {
        // Snap to art pixel grid & 2x2 supersample to eliminate aliasing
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

      // Thermal-throttle horizontal glitch shear
      if (uGlitch > 0.01) {
        float row = floor(uv.y * 44.0);
        float rnd = hash11(row + floor(uTime * 18.0));
        if (rnd > 0.78) {
          uv.x += (rnd - 0.89) * 0.15 * uGlitch;
        }
      }

      vec3 col = sampleClean(uv);

      // Subtle chromatic aberration on heat/glitch
      float ca = (0.0010 * uHeat + 0.005 * uGlitch);
      if (ca > 0.0005) {
        col.r = sampleClean(uv + vec2(ca, 0.0)).r;
        col.b = sampleClean(uv - vec2(ca, 0.0)).b;
      }

      // Clean pixel-art palette quantization with gentle Bayer dithering
      if (uPixelMode > 0.5) {
        float dither = (bayer4(uv * uArtRes) - 0.5) * 0.032;
        float levels = mix(24.0, 16.0, uHeat * 0.45);
        col = floor(clamp(col + dither, 0.0, 1.0) * levels + 0.5) / levels;
      }

      // Thermal vision mode or finger X-ray lens
      float lum = dot(col, vec3(0.299, 0.587, 0.114));
      float aspect = uArtRes.x / max(uArtRes.y, 1.0);
      vec2 dPtr = (uv - uPointer) * vec2(aspect, 1.0);
      float lens = 1.0 - smoothstep(0.11, 0.19, length(dPtr));
      float thermalMix = max(uThermal, uPointerActive * lens * (0.28 + 0.72 * uHeat));

      if (thermalMix > 0.01 && lum > 0.025) {
        float heatSignal = clamp(lum * 1.15 + uHeat * 0.30 + col.r * 0.35 - col.b * 0.15, 0.0, 1.0);
        vec3 tCol = thermalRamp(heatSignal);
        float scan = 0.93 + 0.07 * sin(uv.y * uArtRes.y * 3.14159);
        col = mix(col, tCol * scan, thermalMix);
      }

      // Subtle vignette
      vec2 vig = uv - 0.5;
      col *= 1.0 - dot(vig, vig) * 0.25;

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

// Edge-preserving bilateral filter on depth to remove JPEG ripples while keeping sharp silhouettes
function smoothDepth(rawDepth, size) {
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cIdx = y * size + x;
      const d0 = rawDepth[cIdx];
      if (d0 < 0.03) {
        out[cIdx] = d0;
        continue;
      }
      let sum = 0;
      let wSum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = Math.max(0, Math.min(size - 1, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const nx = Math.max(0, Math.min(size - 1, x + dx));
          const dn = rawDepth[ny * size + nx];
          if (dn < 0.03) continue;
          const diff = Math.abs(dn - d0);
          const w = Math.exp(-(diff * diff) * 180.0);
          sum += dn * w;
          wSum += w;
        }
      }
      out[cIdx] = wSum > 0 ? sum / wSum : d0;
    }
  }
  return out;
}

// --- Diorama Builder (Solid Depth-Displaced Mesh + Floating Steam Splats + Particles) ---
let meshUniforms = null;
let steamUniforms = null;
let particleUniforms = null;
const dioramaGroup = new THREE.Group();
scene.add(dioramaGroup);

async function buildDiorama() {
  const [albedoImg, depthImg, normalImg, maskImg] = await Promise.all([
    loadImage(ASSETS.albedo),
    loadImage(ASSETS.depth),
    loadImage(ASSETS.normals),
    loadImage(ASSETS.mask),
  ]);

  // Full 1024x1024 GPU textures for crisp detail
  const makeTex = (img, srgb = false) => {
    const tex = new THREE.Texture(img);
    tex.needsUpdate = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = true;
    if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  };

  const albedoTex = makeTex(albedoImg, false);
  const normalTex = makeTex(normalImg, false);
  const maskTex = makeTex(maskImg, false);

  const depthRGBA = getGridPixels(depthImg, MESH_RES);
  const maskRGBA = getGridPixels(maskImg, MESH_RES);
  const albedoRGBA = getGridPixels(albedoImg, MESH_RES);

  const rawDepth = new Float32Array(MESH_RES * MESH_RES);
  for (let i = 0; i < MESH_RES * MESH_RES; i++) {
    rawDepth[i] = depthRGBA[i * 4] / 255.0;
  }
  const depth = smoothDepth(rawDepth, MESH_RES);

  // 1. Build solid depth-displaced mesh (cut triangles cleanly at sharp silhouettes)
  const vertexCount = MESH_RES * MESH_RES;
  const positions = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const masks = new Float32Array(vertexCount * 3);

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

      // Collect floating steam splats from upper green mask
      if (mG > 0.35 && y < MESH_RES * 0.52 && (x % 2 === 0 && y % 2 === 0)) {
        const sr = albedoRGBA[idx * 4] / 255.0;
        const sg = albedoRGBA[idx * 4 + 1] / 255.0;
        const sb = albedoRGBA[idx * 4 + 2] / 255.0;
        const lum = sr * 0.3 + sg * 0.59 + sb * 0.11;
        if (lum > 0.04) {
          steamPos.push(px, py, (0.34 - 0.45) * DEPTH_SCALE);
          steamCol.push(sr, sg, sb);
          steamSeed.push(Math.random(), 0.6 + Math.random() * 0.8);
        }
      }
    }
  }

  const indices = [];
  const BG_THRESH = 0.032;
  const TEAR_THRESH = 0.145;

  for (let y = 0; y < MESH_RES - 1; y++) {
    for (let x = 0; x < MESH_RES - 1; x++) {
      const a = y * MESH_RES + x;
      const b = a + 1;
      const c = a + MESH_RES;
      const dIdx = c + 1;

      const da = depth[a];
      const db = depth[b];
      const dc = depth[c];
      const dd = depth[dIdx];

      // Triangle 1: a, c, b
      if (da > BG_THRESH && db > BG_THRESH && dc > BG_THRESH) {
        const dMax = Math.max(da, db, dc);
        const dMin = Math.min(da, db, dc);
        if (dMax - dMin < TEAR_THRESH) {
          indices.push(a, c, b);
        }
      }
      // Triangle 2: b, c, d
      if (db > BG_THRESH && dc > BG_THRESH && dd > BG_THRESH) {
        const dMax = Math.max(db, dc, dd);
        const dMin = Math.min(db, dc, dd);
        if (dMax - dMin < TEAR_THRESH) {
          indices.push(b, c, dIdx);
        }
      }
    }
  }

  const meshGeo = new THREE.BufferGeometry();
  meshGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  meshGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  meshGeo.setAttribute('aMask', new THREE.BufferAttribute(masks, 3));
  meshGeo.setIndex(indices);

  meshUniforms = {
    tAlbedo: { value: albedoTex },
    tNormals: { value: normalTex },
    tMask: { value: maskTex },
    uTime: { value: 0 },
    uHeat: { value: 0 },
    uLightPos: { value: new THREE.Vector3(0.0, 0.2, 1.5) },
  };

  const meshMat = new THREE.ShaderMaterial({
    uniforms: meshUniforms,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec3 aMask;
      uniform float uTime;
      uniform float uHeat;

      varying vec2 vUv;
      varying vec3 vWorldPos;

      void main() {
        vec3 pos = position;
        float t = uTime;

        float isHeat = smoothstep(0.35, 0.7, aMask.r) * (1.0 - smoothstep(0.3, 0.6, aMask.b));
        float isWind = smoothstep(0.35, 0.7, aMask.g);
        float isLiquid = smoothstep(0.35, 0.7, aMask.b);

        // BLUE MASK: Liquid waterfall & pool surface motion
        if (isLiquid > 0.05) {
          float isWaterfall = smoothstep(0.33, 0.42, uv.y);
          float speed = 5.0 + uHeat * 7.5;
          pos.z += sin(uv.y * 55.0 + t * speed + uv.x * 16.0) * 0.008 * isWaterfall * isLiquid;

          float poolDist = length(uv - vec2(0.45, 0.30));
          pos.y += sin(poolDist * 90.0 - t * (3.8 + uHeat * 4.5)) * 0.004 * (1.0 - isWaterfall) * isLiquid;
        }

        // GREEN MASK (bottom roots & cables): gentle breeze sway
        if (isWind > 0.05) {
          float isRoots = 1.0 - smoothstep(0.42, 0.50, uv.y);
          pos.x += sin(t * 2.1 + pos.x * 6.0) * 0.014 * isRoots * isWind;
          pos.z += cos(t * 1.7 + pos.x * 5.0) * 0.008 * isRoots * isWind;
        }

        // RED MASK: subtle thermal vibration on burning GPU cores
        if (isHeat > 0.05 && uHeat > 0.1) {
          pos.z += sin(t * 32.0 + pos.y * 80.0) * 0.005 * uHeat * isHeat;
        }

        vec4 worldPos = modelMatrix * vec4(pos, 1.0);
        vWorldPos = worldPos.xyz;
        vUv = uv;
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;

      uniform sampler2D tAlbedo;
      uniform sampler2D tNormals;
      uniform sampler2D tMask;
      uniform float uTime;
      uniform float uHeat;
      uniform vec3 uLightPos;

      varying vec2 vUv;
      varying vec3 vWorldPos;

      void main() {
        vec3 col = texture2D(tAlbedo, vUv).rgb;
        vec3 nRaw = texture2D(tNormals, vUv).rgb * 2.0 - 1.0;
        vec3 N = normalize(nRaw);
        vec3 m = texture2D(tMask, vUv).rgb;

        float isHeat = smoothstep(0.32, 0.68, m.r) * (1.0 - smoothstep(0.3, 0.6, m.b));
        float isLiquid = smoothstep(0.32, 0.68, m.b);

        // Dynamic interactive spotlight using high-res 1024x1024 surface normals
        vec3 L = normalize(uLightPos - vWorldPos);
        float diff = max(dot(N, L), 0.0);
        vec3 V = vec3(0.0, 0.0, 1.0);
        vec3 H = normalize(L + V);
        float spec = pow(max(dot(N, H), 0.0), 22.0);

        vec3 lightTint = mix(vec3(0.62, 0.94, 1.0), vec3(1.0, 0.44, 0.18), uHeat);
        col = col * (0.88 + diff * (0.24 + uHeat * 0.22)) + lightTint * spec * (0.08 + uHeat * 0.15);

        // BLUE MASK: Animated glowing cyan liquid compute streaks & caustics
        if (isLiquid > 0.02) {
          float isWaterfall = smoothstep(0.33, 0.42, vUv.y);
          float fallFlow = 0.5 + 0.5 * sin(vUv.y * 85.0 + uTime * (6.5 + uHeat * 8.5) + sin(vUv.x * 32.0) * 1.5);
          float poolCaustic = 0.5 + 0.5 * sin(length(vUv - vec2(0.45, 0.30)) * 95.0 - uTime * (4.0 + uHeat * 5.0));
          float shimmer = mix(poolCaustic, fallFlow, isWaterfall);
          vec3 cyanGlow = mix(vec3(0.22, 0.92, 1.0), vec3(0.80, 0.98, 1.0), shimmer);
          col += cyanGlow * (0.10 + shimmer * 0.24 + uHeat * 0.18) * isLiquid;
        }

        // RED MASK: Burning GPU cores, server LEDs & flickering tiny phone screens
        if (isHeat > 0.02) {
          float isPhone = 1.0 - smoothstep(0.36, 0.44, vUv.y);
          float pulse = 0.5 + 0.5 * sin(uTime * (4.5 + uHeat * 11.0) + vUv.y * 28.0 + vUv.x * 19.0);
          vec3 furnace = mix(vec3(1.0, 0.32, 0.05), vec3(1.0, 0.85, 0.35), uHeat * pulse);
          vec3 phoneGlow = vec3(0.55, 0.96, 1.0) * (0.45 + 0.55 * pulse);
          vec3 emissive = mix(furnace, phoneGlow, isPhone);
          col += emissive * (0.20 + uHeat * 0.90) * isHeat;
        }

        // Warm thermal rim glow as the shrine overheats
        if (uHeat > 0.12) {
          float rim = pow(1.0 - max(N.z, 0.0), 2.2);
          col += vec3(1.0, 0.28, 0.06) * rim * uHeat * 0.45;
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  dioramaGroup.add(new THREE.Mesh(meshGeo, meshMat));

  // 2. Soft billowing 3D Gaussian splats for the rising steam plumes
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
          float cycle = fract(aSeed.x + uTime * aSeed.y * (0.22 + uHeat * 0.38));
          p.y += cycle * 0.13;
          p.x += sin(uTime * 1.8 + aSeed.x * 18.0) * 0.025;
          p.z += cos(uTime * 1.4 + aSeed.x * 14.0) * 0.02;

          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = uSize * (0.8 + cycle * 0.8) * (3.2 / max(-mv.z, 0.5));

          vColor = mix(aColor, vec3(1.0, 0.65, 0.45), uHeat * 0.35);
          vAlpha = sin(cycle * 3.14159) * 0.34;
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

  buildParticles();
  resize();
  loaderEl.classList.add('hidden');
}

// --- Atmospheric 3D Particles (Cyan Tokens & GPU Embers) ---
function buildParticles() {
  const count = isMobile ? 200 : 280;
  const pos = new Float32Array(count * 3);
  const seeds = new Float32Array(count * 3);

  for (let i = 0; i < count; i++) {
    const isToken = i % 2 === 0 ? 1.0 : 0.0;
    if (isToken > 0.5) {
      pos[i * 3] = (Math.random() - 0.5) * 0.58 - 0.04;
      pos[i * 3 + 1] = -0.52 + Math.random() * 0.68;
      pos[i * 3 + 2] = 0.06 + Math.random() * 0.24;
    } else {
      pos[i * 3] = (Math.random() - 0.5) * 0.85 + 0.06;
      pos[i * 3 + 1] = 0.05 + Math.random() * 0.8;
      pos[i * 3 + 2] = -0.1 + Math.random() * 0.28;
    }
    seeds[i * 3] = Math.random();
    seeds[i * 3 + 1] = 0.5 + Math.random() * 1.1;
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

        float cycle = fract(phase + uTime * speed * (0.14 + uHeat * 0.28));
        if (isToken > 0.5) {
          p.y += cycle * 0.42;
          p.x += sin(uTime * 2.0 + phase * 25.0) * 0.035;
          vAlpha = sin(cycle * 3.14159) * (0.55 + uHeat * 0.35);
        } else {
          p.y += cycle * (0.52 + uHeat * 0.45);
          p.x += cos(uTime * 2.6 + phase * 31.0) * 0.06;
          vAlpha = sin(cycle * 3.14159) * (0.28 + uHeat * 0.72);
        }

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = uSize * (isToken > 0.5 ? 0.9 : 1.15) * (3.2 / max(-mv.z, 0.5));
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

// --- Procedural Web Audio (Server Fan Hum + Liquid Shimmer) ---
let audioCtx = null;
let fanGain = null;
let fanFilter = null;
let humOsc = null;

function initAudio() {
  if (audioCtx) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  audioCtx = new AC();

  const bufSize = audioCtx.sampleRate * 2;
  const buffer = audioCtx.createBuffer(1, bufSize, audioCtx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < bufSize; i++) data[i] = Math.random() * 2 - 1;

  const noise = audioCtx.createBufferSource();
  noise.buffer = buffer;
  noise.loop = true;

  fanFilter = audioCtx.createBiquadFilter();
  fanFilter.type = 'bandpass';
  fanFilter.frequency.value = 320;
  fanFilter.Q.value = 1.4;

  fanGain = audioCtx.createGain();
  fanGain.gain.value = 0.0;

  noise.connect(fanFilter);
  fanFilter.connect(fanGain);
  fanGain.connect(audioCtx.destination);
  noise.start();

  humOsc = audioCtx.createOscillator();
  humOsc.type = 'sawtooth';
  humOsc.frequency.value = 58;
  const humFilter = audioCtx.createBiquadFilter();
  humFilter.type = 'lowpass';
  humFilter.frequency.value = 140;
  const humGain = audioCtx.createGain();
  humGain.gain.value = 0.04;
  humOsc.connect(humFilter);
  humFilter.connect(humGain);
  humGain.connect(fanGain);
  humOsc.start();
}

function updateAudio() {
  if (!audioCtx || !fanGain) return;
  const now = audioCtx.currentTime;
  const active = state.audioEnabled && !document.hidden;
  const targetVol = active ? 0.08 + state.heat * 0.22 : 0.0;
  fanGain.gain.setTargetAtTime(targetVol, now, 0.12);
  fanFilter.frequency.setTargetAtTime(280 + state.heat * 950, now, 0.15);
  humOsc.frequency.setTargetAtTime(55 + state.heat * 42, now, 0.15);
}

function handleVisibilityChange() {
  if (!audioCtx) return;
  if (document.hidden) {
    audioCtx.suspend();
  } else if (state.audioEnabled) {
    audioCtx.resume();
  }
}

document.addEventListener('visibilitychange', handleVisibilityChange);
window.addEventListener('pagehide', () => {
  if (audioCtx) audioCtx.suspend();
});

// --- Resize ---
function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();

  const fitAspect = Math.min(camera.aspect, 1.0);
  camera.position.z = 3.45 / Math.max(fitAspect, 0.56);

  // 2x supersampled offscreen target in Pixel mode for ultra-clean art pixels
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

  if (steamUniforms) {
    steamUniforms.uSize.value = state.pixelMode ? 16.0 : 26.0;
  }
  if (particleUniforms) {
    particleUniforms.uSize.value = state.pixelMode ? 4.2 : 5.0;
  }
}

window.addEventListener('resize', resize);

// --- Touch & Mouse Parallax Controls (±12° sweet spot) ---
let dragging = false;
let lastX = 0;
let lastY = 0;
const MAX_YAW = THREE.MathUtils.degToRad(12);
const MAX_PITCH = THREE.MathUtils.degToRad(8.5);

function setPointer(clientX, clientY) {
  state.pointerX = clientX / window.innerWidth;
  state.pointerY = 1.0 - clientY / window.innerHeight;
}

canvas.addEventListener('pointerdown', (e) => {
  dragging = true;
  state.pointerActive = true;
  lastX = e.clientX;
  lastY = e.clientY;
  setPointer(e.clientX, e.clientY);
  canvas.setPointerCapture(e.pointerId);
});

canvas.addEventListener('pointermove', (e) => {
  setPointer(e.clientX, e.clientY);
  if (!dragging) return;
  const dx = (e.clientX - lastX) / window.innerWidth;
  const dy = (e.clientY - lastY) / window.innerHeight;
  lastX = e.clientX;
  lastY = e.clientY;

  state.targetYaw = THREE.MathUtils.clamp(state.targetYaw + dx * 0.95, -MAX_YAW, MAX_YAW);
  state.targetPitch = THREE.MathUtils.clamp(state.targetPitch + dy * 0.75, -MAX_PITCH, MAX_PITCH);
});

const endDrag = () => {
  dragging = false;
  state.pointerActive = false;
};
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

window.addEventListener('deviceorientation', (e) => {
  if (e.gamma == null || e.beta == null) return;
  state.gyroYaw = THREE.MathUtils.clamp(THREE.MathUtils.degToRad(e.gamma * 0.2), -0.11, 0.11);
  state.gyroPitch = THREE.MathUtils.clamp(THREE.MathUtils.degToRad((e.beta - 45) * 0.16), -0.08, 0.08);
});

// --- UI Actions ---
function boostCompute(amount = 0.22) {
  state.targetHeat = Math.min(1.08, state.targetHeat + amount);
  state.kwh += 14.5 + Math.random() * 19.0;
  if (state.targetHeat >= 0.98) state.glitch = 1.0;
}

btnCompute.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  state.holdingCompute = true;
  boostCompute(0.18);
});
window.addEventListener('pointerup', () => {
  state.holdingCompute = false;
});
window.addEventListener('pointercancel', () => {
  state.holdingCompute = false;
});

btnPixel.addEventListener('click', () => {
  state.pixelMode = !state.pixelMode;
  btnPixel.classList.toggle('active', state.pixelMode);
  postUniforms.uPixelMode.value = state.pixelMode ? 1.0 : 0.0;
  resize();
});

btnThermal.addEventListener('click', () => {
  state.thermalMode = !state.thermalMode;
  btnThermal.classList.toggle('active', state.thermalMode);
  postUniforms.uThermal.value = state.thermalMode ? 1.0 : 0.0;
});

btnSound.addEventListener('click', () => {
  initAudio();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  state.audioEnabled = !state.audioEnabled;
  btnSound.classList.toggle('active', state.audioEnabled);
  updateAudio();
});

// --- Render Loop ---
const clock = new THREE.Clock();

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;

  if (state.holdingCompute) {
    state.targetHeat = Math.min(1.08, state.targetHeat + dt * 0.55);
    state.kwh += dt * 115.0;
    if (state.targetHeat >= 0.98) state.glitch = Math.max(state.glitch, 0.95);
  } else {
    state.targetHeat = Math.max(0.0, state.targetHeat - dt * 0.09);
  }

  state.heat += (Math.min(state.targetHeat, 1.0) - state.heat) * Math.min(1.0, dt * 5.0);
  state.glitch = Math.max(0.0, state.glitch - dt * 1.4);
  state.kwh += dt * (0.8 + state.heat * 42.0);

  const idleYaw = Math.sin(t * 0.42) * 0.055;
  const idlePitch = Math.cos(t * 0.31) * 0.025;

  if (!dragging) {
    state.targetYaw *= Math.pow(0.96, dt * 60);
    state.targetPitch *= Math.pow(0.96, dt * 60);
  }

  const desiredYaw = THREE.MathUtils.clamp(state.targetYaw + idleYaw + state.gyroYaw, -MAX_YAW, MAX_YAW);
  const desiredPitch = THREE.MathUtils.clamp(state.targetPitch + idlePitch + state.gyroPitch, -MAX_PITCH, MAX_PITCH);

  state.yaw += (desiredYaw - state.yaw) * Math.min(1.0, dt * 7.5);
  state.pitch += (desiredPitch - state.pitch) * Math.min(1.0, dt * 7.5);

  dioramaGroup.rotation.y = state.yaw;
  dioramaGroup.rotation.x = state.pitch;
  dioramaGroup.position.y = Math.sin(t * 0.9) * 0.012;

  if (meshUniforms) {
    meshUniforms.uTime.value = t;
    meshUniforms.uHeat.value = state.heat;
    meshUniforms.uLightPos.value.set((state.pointerX - 0.5) * 2.4, (state.pointerY - 0.5) * 2.4, 1.45);
  }
  if (steamUniforms) {
    steamUniforms.uTime.value = t;
    steamUniforms.uHeat.value = state.heat;
  }
  if (particleUniforms) {
    particleUniforms.uTime.value = t;
    particleUniforms.uHeat.value = state.heat;
  }

  postUniforms.uTime.value = t;
  postUniforms.uHeat.value = state.heat;
  postUniforms.uGlitch.value = state.glitch;
  postUniforms.uPointer.value.set(state.pointerX, state.pointerY);
  postUniforms.uPointerActive.value = state.pointerActive ? 1.0 : 0.0;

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

  updateAudio();

  renderer.setRenderTarget(renderTarget);
  renderer.render(scene, camera);

  renderer.setRenderTarget(null);
  renderer.render(postScene, postCamera);
}

buildDiorama().then(() => {
  animate();
});
