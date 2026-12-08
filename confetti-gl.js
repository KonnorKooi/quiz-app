// WebGL confetti renderer.
// Draws every piece as one instanced quad, so even the "extreme" setting
// (25,000 pieces) stays smooth. Exposes window.confettiGL(options) with the
// same option names as canvas-confetti, and returns false if WebGL is
// unavailable so the caller can fall back.
(function () {
    'use strict';

    const COLORS = ['#26ccff', '#a25afd', '#ff5e7e', '#88ff5a', '#fcff42', '#ffa62d', '#ff36ff'];
    const FLOATS = 8; // x, y, tilt, wobble, flip, size, alpha, shape

    const VERT = `#version 300 es
        layout(location=0) in vec2 aCorner;
        layout(location=1) in vec4 aPos;     // x, y, tilt, wobble
        layout(location=2) in vec4 aMisc;    // flip, size, alpha, shape
        layout(location=3) in vec3 aColor;
        uniform vec2 uRes;
        out vec2 vUv;
        out vec3 vColor;
        out float vAlpha;
        out float vShape;
        out float vShade;
        void main() {
            float flip = cos(aMisc.x);
            vec2 c = aCorner * aMisc.y;
            c.x *= 0.6 + 0.4 * abs(cos(aPos.w));   // wobble squash
            c.y *= flip;                           // 3D-ish flip
            float s = sin(aPos.z), k = cos(aPos.z);
            vec2 p = aPos.xy + vec2(c.x * k - c.y * s, c.x * s + c.y * k);
            vec2 clip = (p / uRes) * 2.0 - 1.0;
            gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
            vUv = aCorner;
            vColor = aColor;
            vAlpha = aMisc.z;
            vShape = aMisc.w;
            vShade = 0.65 + 0.35 * abs(flip);      // darker when edge-on
        }`;

    const FRAG = `#version 300 es
        precision mediump float;
        in vec2 vUv;
        in vec3 vColor;
        in float vAlpha;
        in float vShape;
        in float vShade;
        out vec4 outColor;
        void main() {
            if (vShape > 0.5 && dot(vUv, vUv) > 0.25) discard; // circles
            outColor = vec4(vColor * vShade * vAlpha, vAlpha);
        }`;

    let canvas, gl, instBuf, colorBuf, uRes;
    let data = new Float32Array(0), colors = new Float32Array(0);
    let vel = new Float32Array(0); // per piece: angle, speed, decay, wobbleSpeed, tiltSpeed, flipSpeed, ticks, life
    let count = 0, capacity = 0, rafId = 0, lastTime = 0, failed = false;

    function compile(type, src) {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
        return sh;
    }

    function init() {
        if (gl) return true;
        if (failed) return false;
        try {
            canvas = document.createElement('canvas');
            canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:2000';
            gl = canvas.getContext('webgl2', { premultipliedAlpha: true, antialias: true });
            if (!gl) throw new Error('no webgl2');

            const prog = gl.createProgram();
            gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
            gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG));
            gl.linkProgram(prog);
            if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
            gl.useProgram(prog);
            uRes = gl.getUniformLocation(prog, 'uRes');

            gl.bindVertexArray(gl.createVertexArray());

            const quad = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, quad);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-.5, -.5, .5, -.5, -.5, .5, .5, .5]), gl.STATIC_DRAW);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

            instBuf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
            gl.enableVertexAttribArray(1);
            gl.vertexAttribPointer(1, 4, gl.FLOAT, false, FLOATS * 4, 0);
            gl.vertexAttribDivisor(1, 1);
            gl.enableVertexAttribArray(2);
            gl.vertexAttribPointer(2, 4, gl.FLOAT, false, FLOATS * 4, 16);
            gl.vertexAttribDivisor(2, 1);

            colorBuf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, colorBuf);
            gl.enableVertexAttribArray(3);
            gl.vertexAttribPointer(3, 3, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(3, 1);

            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

            canvas.addEventListener('webglcontextlost', (e) => {
                e.preventDefault();
                cancelAnimationFrame(rafId);
                rafId = 0; count = 0; gl = null; failed = true;
                canvas.remove();
            });
            return true;
        } catch (err) {
            console.warn('WebGL confetti unavailable, falling back:', err.message);
            failed = true;
            gl = null;
            return false;
        }
    }

    function grow(needed) {
        if (needed <= capacity) return;
        const cap = Math.max(needed, capacity * 2, 256);
        const d = new Float32Array(cap * FLOATS); d.set(data.subarray(0, count * FLOATS)); data = d;
        const c = new Float32Array(cap * 3); c.set(colors.subarray(0, count * 3)); colors = c;
        const v = new Float32Array(cap * 8); v.set(vel.subarray(0, count * 8)); vel = v;
        capacity = cap;
    }

    function hexToRgb(hex) {
        const n = parseInt(hex.slice(1), 16);
        return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
    }

    function resize() {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.round(window.innerWidth * dpr), h = Math.round(window.innerHeight * dpr);
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
        return dpr;
    }

    function fire(opts) {
        if (!init()) return false;
        if (!canvas.isConnected) document.body.appendChild(canvas);
        if (opts.zIndex != null) canvas.style.zIndex = opts.zIndex;
        const dpr = resize();

        const n = Math.max(0, Math.floor(opts.particleCount ?? 50));
        const angle = (opts.angle ?? 90) * Math.PI / 180;
        const spread = (opts.spread ?? 45) * Math.PI / 180;
        const startVelocity = (opts.startVelocity ?? 45) * dpr;
        const scalar = opts.scalar ?? 1;
        const decay = opts.decay ?? 0.9;
        const ticks = opts.ticks ?? 200;
        const ox = (opts.origin?.x ?? 0.5) * canvas.width;
        const oy = (opts.origin?.y ?? 0.5) * canvas.height;
        const palette = (opts.colors ?? COLORS).map(hexToRgb);

        grow(count + n);
        for (let i = 0; i < n; i++) {
            const j = count++;
            const d = j * FLOATS, v = j * 8, c = j * 3;
            data[d] = ox; data[d + 1] = oy;
            data[d + 2] = Math.random() * Math.PI;           // tilt
            data[d + 3] = Math.random() * 10;                // wobble phase
            data[d + 4] = Math.random() * Math.PI * 2;       // flip phase
            data[d + 5] = 10 * scalar * dpr;                 // size
            data[d + 6] = 1;                                 // alpha
            data[d + 7] = Math.random() < 0.3 ? 1 : 0;       // 30% circles
            vel[v] = -angle + (0.5 * spread - Math.random() * spread);
            vel[v + 1] = startVelocity * 0.5 + Math.random() * startVelocity;
            vel[v + 2] = decay;
            vel[v + 3] = 0.03 + Math.random() * 0.05;        // wobble speed
            vel[v + 4] = (Math.random() - 0.5) * 0.2;        // tilt speed
            vel[v + 5] = 0.05 + Math.random() * 0.15;        // flip speed
            vel[v + 6] = ticks;
            vel[v + 7] = 0;                                  // age
            const col = palette[(Math.random() * palette.length) | 0];
            colors[c] = col[0]; colors[c + 1] = col[1]; colors[c + 2] = col[2];
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, colorBuf);
        gl.bufferData(gl.ARRAY_BUFFER, colors.subarray(0, count * 3), gl.DYNAMIC_DRAW);

        state.gravity = (opts.gravity ?? 1) * 3 * dpr;
        state.drift = (opts.drift ?? 0) * dpr;
        if (!rafId) { lastTime = performance.now(); rafId = requestAnimationFrame(frame); }
        return true;
    }

    const state = { gravity: 3, drift: 0 };

    function frame(now) {
        // Step in 60 fps units so speed is the same on 60 Hz and 144 Hz screens.
        const step = Math.min((now - lastTime) / (1000 / 60), 3);
        lastTime = now;
        resize();

        const g = state.gravity, drift = state.drift, h = canvas.height;
        let alive = 0;
        for (let i = 0; i < count; i++) {
            const d = i * FLOATS, v = i * 8;
            vel[v + 7] += step;
            const age = vel[v + 7], life = vel[v + 6];
            if (age >= life || data[d + 1] > h + 50) continue;

            const speed = vel[v + 1];
            data[d] += (Math.cos(vel[v]) * speed + drift) * step;
            data[d + 1] += (Math.sin(vel[v]) * speed + g) * step;
            vel[v + 1] = speed * Math.pow(vel[v + 2], step);
            data[d + 3] += vel[v + 3] * step;
            data[d] += Math.cos(data[d + 3]) * 0.6 * step;   // side-to-side flutter
            data[d + 2] += vel[v + 4] * step;
            data[d + 4] += vel[v + 5] * step;
            data[d + 6] = 1 - age / life;

            if (alive !== i) {   // compact live pieces to the front
                data.copyWithin(alive * FLOATS, d, d + FLOATS);
                vel.copyWithin(alive * 8, v, v + 8);
                colors.copyWithin(alive * 3, i * 3, i * 3 + 3);
            }
            alive++;
        }
        const compacted = alive !== count;
        count = alive;

        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        if (count === 0) {
            rafId = 0;
            canvas.remove();
            return;
        }

        gl.uniform2f(uRes, canvas.width, canvas.height);
        gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
        gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, count * FLOATS), gl.DYNAMIC_DRAW);
        if (compacted) {
            gl.bindBuffer(gl.ARRAY_BUFFER, colorBuf);
            gl.bufferData(gl.ARRAY_BUFFER, colors.subarray(0, count * 3), gl.DYNAMIC_DRAW);
        }
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
        rafId = requestAnimationFrame(frame);
    }

    window.confettiGL = fire;
})();
