![GPU SHRINE // Composition Pipeline](assets/pipeline.jpg)

# GPU SHRINE // UNIT 01

An interactive 2.5D WebGL diorama built from a single concept image, three facial expression swaps, and dense visual perception maps (`depth`, `normals`, `mask`) generated with **Nano Banana 3**, rendered in real time with **Three.js** and custom **GLSL** shaders. Zero build step—pure vanilla JS, built and iterated from a phone.

- **Live:** https://arturitu.github.io/gpu-shrine/

## Composition Pipeline

1. **Nano Banana 3 (Assets)**
   - `albedo.jpg` — base diorama illustration (1024×1024).
   - `blink.jpg`, `lookdown.jpg`, `overload.jpg` — discrete zero-fade facial expression swaps.
   - `depth.jpg`, `normals.jpg`, `mask.jpg` — depth displacement, surface normals, and semantic masks for water, smoke, emissives, and ground regions.
2. **Three.js (2.5D Geometry)**
   - High-resolution continuous mesh displaced from the bilateral-filtered depth map (`260×260` on mobile, `340×340` on desktop) with baked ambient occlusion and UV-scoped server rack LEDs.
3. **Custom GLSL Shaders**
   - **Flow-Map Water:** monotonic time-integrated advection, subtle waterfall undulation, falling droplets, splashes, and mist.
   - **Volumetric Smoke & Embers:** painterly billboarded quad batch with directional lighting and furnace under-glow.
   - **Surface-Aware 3D Rain:** drops targeted to real diorama surface coordinates with synchronized impact splashes and expanding ground ripple rings.
   - **Glitch Post-FX:** render-target post-processing pass with chromatic aberration, scanline shifts, and vignette.

## Controls

- **Drag / Tilt:** ±17.5° yaw & ±9.5° pitch parallax (mouse, touch, or mobile gyroscope).
- **Pinch / Scroll:** zoom (`0.78×` – `2.6×`).
- **`+ CLAIM FREE COMPUTE`:** hold to push thermal load, ramp smoke/embers, and trigger overload expression + glitch snaps.
- **Auto Mode:** activates after 3.5s idle, reveals the 1:1 specimen capture frame with a `900`-frame (`15s`) loop counter, and hides automatically on touch.
