import * as THREE from 'three';

const ASSETS = {
  albedo: 'assets/albedo.jpg',
  depth: 'assets/depth.jpg',
  normals: 'assets/normals.jpg',
  mask: 'assets/mask.jpg',
};

const isMobile = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
const GRID_SIZE = isMobile ? 340 : 420;
const DEPTH_SCALE = 0.82;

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
  antialias: false,
  powerPreference: 'high-performance',
});
renderer.setClearColor(0x050608, 1);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 20);
camera.position.set(0, 0, 3.35);

// Offscreen render target for crisp pixel-art post-processing
let renderTarget = new THREE.WebGLRenderTarget(320, 320, {
  minFilter: THREE.NearestFilter,
  magFilter: THREE.NearestFilter,
  format: THREE.RGBAFormat,
  depthBuffer: true,
});

// Fullscreen post-processing scene
const postScene = new THREE.Scene();
const postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

const postUniforms = {
  tDiffuse: { value: renderTarget.texture },
  uResolution: { value: new THREE.Vector2(320, 320) },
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
    uniform vec2 uResolution;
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

    void main() {
      vec2 uv = vUv;

      // Thermal-throttle horizontal glitch shear
      if (uGlitch > 0.01) {
        float row = floor(uv.y * 42.0);
        float rnd = hash11(row + floor(uTime * 18.0));
        if (rnd > 0.78) {
          uv.x += (rnd - 0.89) * 0.16 * uGlitch;
        }
      }

      // Snap to low-res pixel grid when Pixel mode is active
      vec2 sampleUv = uv;
      if (uPixelMode > 0.5) {
        sampleUv = (floor(uv * uResolution) + 0.5) / uResolution;
      }

      // Subtle chromatic aberration on heat/glitch
      float ca = (0.0012 * uHeat + 0.006 * uGlitch);
      vec4 tex = texture2D(tDiffuse, sampleUv);
      vec3 col = tex.rgb;
      if (ca > 0.0005) {
        col.r = texture2D(tDiffuse, sampleUv + vec2(ca, 0.0)).r;
        col.b = texture2D(tDiffuse, sampleUv - vec2(ca, 0.0)).b;
      }

      // Pixel-art crisp outline + ordered dithering & color quantization
      if (uPixelMode > 0.5) {
        vec2 px = 1.0 / uResolution;
        float cL = dot(col, vec3(0.299, 0.587, 0.114));
        float nL = dot(texture2D(tDiffuse, sampleUv + vec2(0.0, px.y)).rgb, vec3(0.299, 0.587, 0.114));
        float sL = dot(texture2D(tDiffuse, sampleUv - vec2(0.0, px.y)).rgb, vec3(0.299, 0.587, 0.114));
        float eL = dot(texture2D(tDiffuse, sampleUv + vec2(px.x, 0.0)).rgb, vec3(0.299, 0.587, 0.114));
        float wL = dot(texture2D(tDiffuse, sampleUv - vec2(px.x, 0.0)).rgb, vec3(0.299, 0.587, 0.114));
        float edge = abs(cL - nL) + abs(cL - sL) + abs(cL - eL) + abs(cL - wL);

        // Darken crisp silhouettes slightly
        col *= 1.0 - smoothstep(0.28, 0.65, edge) * 0.35;

        // Bayer 4x4 ordered dithering into rich 24-level retro palette
        float dither = (bayer4(uv * uResolution) - 0.5) * 0.045;
        float levels = mix(22.0, 14.0, uHeat * 0.5);
        col = floor(clamp(col + dither, 0.0, 1.0) * levels + 0.5) / levels;
      }

      // Thermal vision mode or finger X-ray lens
      float lum = dot(col, vec3(0.299, 0.587, 0.114));
      float aspect = uResolution.x / max(uResolution.y, 1.0);
      vec2 dPtr = (uv - uPointer) * vec2(aspect, 1.0);
      float lens = 1.0 - smoothstep(0.11, 0.19, length(dPtr));
      float thermalMix = max(uThermal, uPointerActive * lens * (0.28 + 0.72 * uHeat));

      if (thermalMix > 0.01 && lum > 0.03) {
        float heatSignal = clamp(lum * 1.15 + uHeat * 0.32 + col.r * 0.35 - col.b * 0.15, 0.0, 1.0);
        vec3 tCol = thermalRamp(heatSignal);
        // Subtle scanlines inside thermal view
        float scan = 0.92 + 0.08 * sin(uv.y * uResolution.y * 3.14159);
        col = mix(col, tCol * scan, thermalMix);
      }

      // Subtle vignette
      vec2 vig = uv - 0.5;
      col *= 1.0 - dot(vig, vig) * 0.32;

      gl_FragColor = vec4(col, 1.0);
    }
  `,
});

postScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), postMaterial));

// --- Helper: load image to ImageData ---
function loadImageData(src, size) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = size;
      c.height = size;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, size, size);
      resolve(ctx.getImageData(0, 0, size, size).data);
    };
    img.onerror = reject;
    img.src = src;
  });
}

// --- Splat Diorama Builder ---
let splatUniforms = null;
let particleUniforms = null;
const dioramaGroup = new THREE.Group();
scene.add(dioramaGroup);

async function buildDiorama() {
  const [albedoData, depthData, normalData, maskData] = await Promise.all([
    loadImageData(ASSETS.albedo, GRID_SIZE),
    loadImageData(ASSETS.depth, GRID_SIZE),
    loadImageData(ASSETS.normals, GRID_SIZE),
    loadImageData(ASSETS.mask, GRID_SIZE),
  ]);

  const positions = [];
  const colors = [];
  const normals = [];
  const masks = [];
  const uvs = [];
  const sizes = [];

  const getDepth = (x, y) => {
    const cx = Math.max(0, Math.min(GRID_SIZE - 1, x));
    const cy = Math.max(0, Math.min(GRID_SIZE - 1, y));
    return depthData[(cy * GRID_SIZE + cx) * 4] / 255.0;
  };

  for (let y = 0; y < GRID_SIZE; y++) {
    for (let x = 0; x < GRID_SIZE; x++) {
      const i = (y * GRID_SIZE + x) * 4;
      const r = albedoData[i] / 255.0;
      const g = albedoData[i + 1] / 255.0;
      const b = albedoData[i + 2] / 255.0;
      const lum = r * 0.299 + g * 0.587 + b * 0.114;

      const mR = maskData[i] / 255.0;
      const mG = maskData[i + 1] / 255.0;
      const mB = maskData[i + 2] / 255.0;

      let d = depthData[i] / 255.0;
      const isSteam = mG > 0.35 && y < GRID_SIZE * 0.55;

      // Skip pure empty black background (keep steam plumes)
      if (d < 0.035 && !isSteam) continue;
      if (lum < 0.025 && d < 0.07 && !isSteam) continue;

      if (isSteam && d < 0.12) {
        d = 0.36; // Place steam around cooling-tower depth
      }

      // Detect depth jump to avoid flying-pixel bridges
      const dR = getDepth(x + 1, y);
      const dD = getDepth(x, y + 1);
      const grad = Math.abs(d - dR) + Math.abs(d - dD);
      if (grad > 0.24 && !isSteam) continue;

      const u = x / (GRID_SIZE - 1);
      const v = 1.0 - y / (GRID_SIZE - 1);

      // Perspective-friendly 3D placement
      const px = (u - 0.5) * 1.92;
      const py = (v - 0.5) * 1.92;
      const pz = (d - 0.45) * DEPTH_SCALE;

      // Decode camera-space normal
      let nx = (normalData[i] / 255.0) * 2.0 - 1.0;
      let ny = (normalData[i + 1] / 255.0) * 2.0 - 1.0;
      let nz = (normalData[i + 2] / 255.0) * 2.0 - 1.0;
      const nLen = Math.hypot(nx, ny, nz) || 1.0;
      nx /= nLen;
      ny /= nLen;
      nz /= nLen;

      positions.push(px, py, pz);
      colors.push(r, g, b);
      normals.push(nx, ny, nz);
      masks.push(mR, mG, mB);
      uvs.push(u, v);

      // Slightly larger splats on continuous surfaces, tighter on edges
      const edgeTighten = Math.max(0.65, 1.0 - grad * 2.2);
      const steamBoost = isSteam ? 1.45 : 1.0;
      sizes.push(edgeTighten * steamBoost);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('aColor', new THREE.Float32BufferAttribute(colors, 3));
  geo.setAttribute('aNormal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('aMask', new THREE.Float32BufferAttribute(masks, 3));
  geo.setAttribute('aUv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setAttribute('aSize', new THREE.Float32BufferAttribute(sizes, 1));

  splatUniforms = {
    uTime: { value: 0 },
    uHeat: { value: 0 },
    uBaseSize: { value: 5.0 },
    uLightPos: { value: new THREE.Vector3(0.0, 0.2, 1.4) },
    uPixelMode: { value: 1.0 },
  };

  const splatMat = new THREE.ShaderMaterial({
    uniforms: splatUniforms,
    transparent: false,
    depthTest: true,
    depthWrite: true,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute vec3 aNormal;
      attribute vec3 aMask;
      attribute vec2 aUv;
      attribute float aSize;

      uniform float uTime;
      uniform float uHeat;
      uniform float uBaseSize;

      varying vec3 vColor;
      varying vec3 vNormal;
      varying vec3 vMask;
      varying vec2 vUv;
      varying vec3 vWorldPos;

      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
      }

      void main() {
        vec3 pos = position;
        float t = uTime;

        // Clean channel isolation from RGB mask
        float isHeat = smoothstep(0.35, 0.7, aMask.r) * (1.0 - smoothstep(0.3, 0.6, aMask.b));
        float isWind = smoothstep(0.35, 0.7, aMask.g);
        float isLiquid = smoothstep(0.35, 0.7, aMask.b);

        // 1. BLUE MASK: Cyan liquid compute waterfall & pool ripples
        if (isLiquid > 0.05) {
          float isWaterfall = smoothstep(0.33, 0.42, aUv.y);
          float flowSpeed = 4.5 + uHeat * 7.0;
          // Waterfall ripples pouring downward
          float fallWave = sin(aUv.y * 55.0 + t * flowSpeed + aUv.x * 14.0);
          pos.z += fallWave * 0.012 * isWaterfall * isLiquid;
          pos.x += cos(aUv.y * 38.0 + t * flowSpeed * 0.7) * 0.004 * isWaterfall * isLiquid;

          // Pool concentric ripples
          float poolDist = length(aUv - vec2(0.45, 0.30));
          float poolWave = sin(poolDist * 95.0 - t * (3.5 + uHeat * 4.0));
          pos.y += poolWave * 0.006 * (1.0 - isWaterfall) * isLiquid;
        }

        // 2. GREEN MASK: Rising steam plumes (top) & swaying roots/cables (bottom)
        if (isWind > 0.05) {
          float isSteam = smoothstep(0.45, 0.55, aUv.y);
          // Steam billows upward and drifts
          float rise = mod(t * (0.28 + uHeat * 0.45) + hash(aUv * 9.0), 1.0);
          pos.y += isSteam * rise * 0.085 * isWind;
          pos.x += isSteam * sin(t * 2.2 + aUv.y * 18.0) * 0.022 * isWind;
          pos.z += isSteam * cos(t * 1.7 + aUv.x * 16.0) * 0.018 * isWind;

          // Hanging roots & cables sway gently in the breeze
          float sway = sin(t * 2.0 + pos.x * 6.0) * 0.018 * (1.0 - isSteam) * isWind;
          pos.x += sway;
          pos.z += cos(t * 1.6 + pos.x * 5.0) * 0.010 * (1.0 - isSteam) * isWind;
        }

        // 3. RED MASK: Thermal shimmer & vibration on burning GPU cores
        if (isHeat > 0.05 && uHeat > 0.05) {
          float jitter = sin(t * 36.0 + pos.y * 90.0 + pos.x * 70.0);
          pos.z += jitter * 0.008 * uHeat * isHeat;
          pos.x += cos(t * 29.0 + pos.y * 80.0) * 0.004 * uHeat * isHeat;
        }

        vec4 worldPos = modelMatrix * vec4(pos, 1.0);
        vec4 mvPosition = viewMatrix * worldPos;
        gl_Position = projectionMatrix * mvPosition;

        // Perspective-scaled splat size
        float perspectiveScale = 3.35 / max(-mvPosition.z, 0.5);
        gl_PointSize = clamp(uBaseSize * aSize * perspectiveScale, 1.5, 22.0);

        vColor = aColor;
        vNormal = normalize(normalMatrix * aNormal);
        vMask = vec3(isHeat, isWind, isLiquid);
        vUv = aUv;
        vWorldPos = worldPos.xyz;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;

      uniform float uTime;
      uniform float uHeat;
      uniform vec3 uLightPos;
      uniform float uPixelMode;

      varying vec3 vColor;
      varying vec3 vNormal;
      varying vec3 vMask;
      varying vec2 vUv;
      varying vec3 vWorldPos;

      void main() {
        // Elliptical surfel foreshortening oriented by view-space normal
        vec2 c = gl_PointCoord * 2.0 - 1.0;
        vec2 nXY = vNormal.xy;
        float tilt = clamp(length(nXY), 0.0, 0.72);
        vec2 tangent = tilt > 0.001 ? nXY / tilt : vec2(1.0, 0.0);
        float along = dot(c, tangent);
        float across = dot(c, vec2(-tangent.y, tangent.x));
        float squash = 1.0 / (1.0 - tilt * 0.42);
        float r2 = (along * squash) * (along * squash) + across * across;

        // Crisp Gaussian/surfel falloff
        float alpha = exp(-2.4 * r2);
        if (r2 > 1.0 || alpha < 0.22) discard;

        vec3 col = vColor;
        vec3 N = normalize(vNormal);

        // Interactive dynamic spotlight using 3D surface normals
        vec3 L = normalize(uLightPos - vWorldPos);
        float diff = max(dot(N, L), 0.0);
        vec3 V = vec3(0.0, 0.0, 1.0);
        vec3 H = normalize(L + V);
        float spec = pow(max(dot(N, H), 0.0), 20.0);

        vec3 lightTint = mix(vec3(0.65, 0.95, 1.0), vec3(1.0, 0.42, 0.18), uHeat);
        col = col * (0.86 + diff * (0.28 + uHeat * 0.22)) + lightTint * spec * (0.09 + uHeat * 0.16);

        // BLUE MASK: Animated glowing cyan liquid compute
        if (vMask.z > 0.05) {
          float isWaterfall = smoothstep(0.33, 0.42, vUv.y);
          float streak = 0.5 + 0.5 * sin(vUv.y * 70.0 + uTime * (6.0 + uHeat * 8.0) + vUv.x * 22.0);
          float shimmer = mix(0.5 + 0.5 * sin(uTime * 4.0 + vUv.x * 30.0), streak, isWaterfall);
          vec3 cyanGlow = mix(vec3(0.25, 0.92, 1.0), vec3(0.75, 0.98, 1.0), shimmer);
          col += cyanGlow * (0.14 + shimmer * 0.22 + uHeat * 0.18) * vMask.z;
        }

        // RED MASK: Burning GPU cores, server LEDs & phone screens
        if (vMask.x > 0.05) {
          float isPhone = 1.0 - smoothstep(0.36, 0.44, vUv.y);
          float pulse = 0.5 + 0.5 * sin(uTime * (4.0 + uHeat * 11.0) + vUv.y * 24.0 + vUv.x * 17.0);
          vec3 furnace = mix(vec3(1.0, 0.34, 0.05), vec3(1.0, 0.82, 0.35), uHeat * pulse);
          vec3 phoneGlow = vec3(0.55, 0.95, 1.0) * (0.4 + 0.6 * pulse);
          vec3 emissive = mix(furnace, phoneGlow, isPhone);
          col += emissive * (0.22 + uHeat * 0.85) * vMask.x;
        }

        // Global subtle heat tint on the shrine when overheating
        if (uHeat > 0.15) {
          float rim = pow(1.0 - max(N.z, 0.0), 2.2);
          col += vec3(1.0, 0.26, 0.06) * rim * uHeat * 0.45;
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  const splatPoints = new THREE.Points(geo, splatMat);
  dioramaGroup.add(splatPoints);

  buildParticles();
  resize();
  loaderEl.classList.add('hidden');
}

// --- Atmospheric 3D Particles (Tokens & GPU Embers) ---
function buildParticles() {
  const count = isMobile ? 220 : 320;
  const pos = new Float32Array(count * 3);
  const seeds = new Float32Array(count * 3); // x: phase, y: speed, z: type (0=ember, 1=token)

  for (let i = 0; i < count; i++) {
    const isToken = i % 2 === 0 ? 1.0 : 0.0;
    if (isToken > 0.5) {
      // Around the cyan waterfall & pool
      pos[i * 3] = (Math.random() - 0.5) * 0.65 - 0.04;
      pos[i * 3 + 1] = -0.55 + Math.random() * 0.72;
      pos[i * 3 + 2] = 0.05 + Math.random() * 0.28;
    } else {
      // Rising from the cracked GPU head & cooling towers
      pos[i * 3] = (Math.random() - 0.5) * 0.95 + 0.05;
      pos[i * 3 + 1] = 0.05 + Math.random() * 0.85;
      pos[i * 3 + 2] = -0.15 + Math.random() * 0.35;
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
    uSize: { value: 3.5 },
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
          // Mist / token sparks rising gently from the pool
          p.y += cycle * 0.45;
          p.x += sin(uTime * 2.0 + phase * 25.0) * 0.04;
          vAlpha = sin(cycle * 3.14159) * (0.55 + uHeat * 0.35);
        } else {
          // GPU embers rising faster with heat
          p.y += cycle * (0.55 + uHeat * 0.45);
          p.x += cos(uTime * 2.6 + phase * 31.0) * 0.07;
          vAlpha = sin(cycle * 3.14159) * (0.28 + uHeat * 0.72);
        }

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = uSize * (isToken > 0.5 ? 0.9 : 1.15) * (3.0 / max(-mv.z, 0.5));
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

  // Filtered noise for GPU cooling fans + waterfall mist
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

  // Low electrical transformer hum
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
  const targetVol = state.audioEnabled ? 0.08 + state.heat * 0.22 : 0.0;
  fanGain.gain.setTargetAtTime(targetVol, now, 0.12);
  fanFilter.frequency.setTargetAtTime(280 + state.heat * 950, now, 0.15);
  humOsc.frequency.setTargetAtTime(55 + state.heat * 42, now, 0.15);
}

// --- Resize ---
function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();

  // Adjust camera distance so the 1:1 diorama fits nicely on both portrait mobile & landscape desktop
  const fitAspect = Math.min(camera.aspect, 1.0);
  camera.position.z = 3.25 / Math.max(fitAspect, 0.56);

  // Offscreen target resolution: crisp pixel grid in Pixel mode, full res otherwise
  const pixelShortSide = isMobile ? 230 : 280;
  let rtW, rtH;
  if (state.pixelMode) {
    if (w < h) {
      rtW = pixelShortSide;
      rtH = Math.round((pixelShortSide * h) / w);
    } else {
      rtH = pixelShortSide;
      rtW = Math.round((pixelShortSide * w) / h);
    }
  } else {
    const dpr = Math.min(window.devicePixelRatio, 2);
    rtW = Math.round(w * dpr);
    rtH = Math.round(h * dpr);
  }

  renderTarget.setSize(rtW, rtH);
  postUniforms.uResolution.value.set(rtW, rtH);

  // Scale splat size proportionally to render target size so surfaces stay seamless
  if (splatUniforms) {
    const minDim = Math.min(rtW, rtH);
    splatUniforms.uBaseSize.value = (minDim / GRID_SIZE) * (state.pixelMode ? 2.55 : 2.15);
  }
  if (particleUniforms) {
    particleUniforms.uSize.value = state.pixelMode ? 2.4 : 4.2;
  }
}

window.addEventListener('resize', resize);

// --- Touch & Mouse Parallax Controls (±15° sweet spot) ---
let dragging = false;
let lastX = 0;
let lastY = 0;
const MAX_YAW = THREE.MathUtils.degToRad(15);
const MAX_PITCH = THREE.MathUtils.degToRad(11);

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

  state.targetYaw = THREE.MathUtils.clamp(state.targetYaw + dx * 1.15, -MAX_YAW, MAX_YAW);
  state.targetPitch = THREE.MathUtils.clamp(state.targetPitch + dy * 0.95, -MAX_PITCH, MAX_PITCH);
});

const endDrag = () => {
  dragging = false;
  state.pointerActive = false;
};
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

// Subtle mobile gyroscope parallax
window.addEventListener('deviceorientation', (e) => {
  if (e.gamma == null || e.beta == null) return;
  state.gyroYaw = THREE.MathUtils.clamp(THREE.MathUtils.degToRad(e.gamma * 0.25), -0.14, 0.14);
  state.gyroPitch = THREE.MathUtils.clamp(THREE.MathUtils.degToRad((e.beta - 45) * 0.2), -0.1, 0.1);
});

// --- UI Actions ---
function boostCompute(amount = 0.22) {
  state.targetHeat = Math.min(1.08, state.targetHeat + amount);
  state.kwh += 14.5 + Math.random() * 19.0;
  if (state.targetHeat >= 0.98) {
    state.glitch = 1.0;
  }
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
  if (splatUniforms) splatUniforms.uPixelMode.value = state.pixelMode ? 1.0 : 0.0;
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

  // Heat dynamics
  if (state.holdingCompute) {
    state.targetHeat = Math.min(1.08, state.targetHeat + dt * 0.55);
    state.kwh += dt * 115.0;
    if (state.targetHeat >= 0.98) state.glitch = Math.max(state.glitch, 0.95);
  } else {
    state.targetHeat = Math.max(0.0, state.targetHeat - dt * 0.09);
  }

  state.heat += (Math.min(state.targetHeat, 1.0) - state.heat) * Math.min(1.0, dt * 5.0);
  state.glitch = Math.max(0.0, state.glitch - dt * 1.4);

  // Passive free-tier energy drip
  state.kwh += dt * (0.8 + state.heat * 42.0);

  // Subtle idle breathing orbit blended with touch & gyro
  const idleYaw = Math.sin(t * 0.42) * 0.065;
  const idlePitch = Math.cos(t * 0.31) * 0.032;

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
  dioramaGroup.position.y = Math.sin(t * 0.9) * 0.015;

  // Update shaders
  if (splatUniforms) {
    splatUniforms.uTime.value = t;
    splatUniforms.uHeat.value = state.heat;
    const lx = (state.pointerX - 0.5) * 2.4;
    const ly = (state.pointerY - 0.5) * 2.4;
    splatUniforms.uLightPos.value.set(lx, ly, 1.35);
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

  // Update minimal HUD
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

  // Pass 1: Render 3D splat diorama to offscreen target
  renderer.setRenderTarget(renderTarget);
  renderer.render(scene, camera);

  // Pass 2: Pixel-art / thermal / glitch post-process to screen
  renderer.setRenderTarget(null);
  renderer.render(postScene, postCamera);
}

buildDiorama().then(() => {
  animate();
});
