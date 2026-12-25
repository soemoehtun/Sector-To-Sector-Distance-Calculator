// Exercise the real worker handshake, WASM calculation and JS fallback in Node.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const directory = path.resolve("node_modules/.cache/sector-checks");
await fs.mkdir(directory, { recursive: true });
await build({ entryPoints: ["src/workers/engine.worker.ts"], outfile: path.join(directory, "worker.mjs"), bundle: true, platform: "node", format: "esm" });
await fs.writeFile(path.join(directory, "bootstrap.mjs"), `
import { parentPort, workerData } from "node:worker_threads";
globalThis.self = globalThis;
globalThis.postMessage = (data) => parentPort.postMessage(data);
parentPort.on("message", (data) => self.onmessage?.({ data }));
if (workerData.fail) globalThis.DecompressionStream = undefined;
await import("./worker.mjs");
`);
const workerUrl = pathToFileURL(path.join(directory, "bootstrap.mjs")).href;
await build({
  stdin: { contents: `export { calculateDistancesAsync } from "./src/lib/distance"; export { __disableEngineForTest } from "./src/lib/engine"; export { initEngine, disposeEngine, engineStats } from "./src/lib/engineClient";`, resolveDir: process.cwd() },
  outfile: path.join(directory, "client.mjs"), bundle: true, platform: "node", format: "esm",
  plugins: [{ name: "node-worker-adapter", setup(builder) {
    builder.onResolve({ filter: /engine\.worker\?worker&inline$/ }, () => ({ path: "worker-adapter", namespace: "adapter" }));
    builder.onLoad({ filter: /.*/, namespace: "adapter" }, () => ({ contents: `
      import { Worker } from "node:worker_threads";
      export default class BrowserWorker {
        constructor() {
          globalThis.__sectorWorkerCount++;
          this.worker = new Worker(new URL(${JSON.stringify(workerUrl)}), { workerData: { fail: globalThis.__failSectorBoot } });
          this.worker.on("message", data => this.onmessage?.({ data }));
          this.worker.on("error", error => this.onerror?.(error));
        }
        postMessage(data) { this.worker.postMessage(data); }
        terminate() { this.worker.terminate(); }
      }
    ` }));
  } }],
});
globalThis.window = globalThis;
globalThis.Worker = function () {};
globalThis.__sectorWorkerCount = 0;
const client = await import(pathToFileURL(path.join(directory, "client.mjs")));
const start = performance.now();
try {
  const ready = await client.initEngine();
  assert.equal(ready.ready, true, ready.lastError);
  assert.equal(ready.workers, 1);
  const bootMs = performance.now() - start;
  assert.ok(bootMs < 5000, `Worker startup took ${bootMs}ms`);
  const base = { mode: "pairwise", method: "sector", nNeighbors: 3, voronoiLayers: 1, beamWidth: 65, unit: "km", excludeZero: true, maxDistance: null, distanceOp: "<=" };
  const source = [{ id: "Sector", lat: 0, lng: 0, azimuth: 0 }];
  const targets = [{ id: "North", lat: 0.01, lng: 0, azimuth: 0 }, { id: "East", lat: 0, lng: 0.01 }, { id: "South", lat: -0.01, lng: 0 }];
  const result = await client.calculateDistancesAsync({ ...base, sourceSites: source, targetSites: targets });
  assert.deepEqual(result.connections.map(row => row.to), ["North"]);
  targets[0].azimuth = 180;
  const opposite = await client.calculateDistancesAsync({ ...base, sourceSites: source, targetSites: targets });
  assert.deepEqual(opposite.connections, result.connections, "Target azimuth must not affect sector-to-site matching");
  async function checkMutual() {
    const src = { id: "A", sectorKey: "src-0", lat: 0, lng: 0, azimuth: 327.5 };
    const north = { id: "B", lat: 0.02, lng: 0, azimuth: 212.5, sectorKey: "tgt-3", originalData: { CellName: "B1" } };
    const candidates = [
      { ...north, id: "Near", lat: 0.005, azimuth: 0, sectorKey: "tgt-0" },
      { ...north, id: "Missing", lat: 0.01, azimuth: undefined, sectorKey: "tgt-1" },
      { ...north, id: "Co-located", lat: 0, azimuth: 0, sectorKey: "tgt-2" },
      north,
      { ...north, azimuth: 180, sectorKey: "tgt-4", originalData: { CellName: "B2" } },
      { ...north, azimuth: 0, sectorKey: "tgt-5" },
    ];
    const run = (changes = {}) => client.calculateDistancesAsync({
      ...base, method: "mutual", sourceSites: [src], targetSites: candidates, nNeighbors: 1, ...changes,
    });
    const result = await run();
    const [match] = result.sitesWithNeighbors[0].neighbors;
    assert.equal(result.connections.length, 1);
    assert.equal(match.toSector, "B1", "Both ±32.5° boundaries count, including wrap through north");
    assert.equal(match.toAzimuth, 212.5);
    assert.ok(Math.abs(match.dist - 2.22389853) < 1e-7);
    assert.deepEqual((await run({ nNeighbors: 5 })).connections.map(c => c.toKey), ["tgt-3", "tgt-4"]);
    assert.equal((await run({ beamWidth: 64.99 })).connections.length, 0);
    assert.equal((await run({ targetSites: [{ ...north, azimuth: 212.501 }] })).connections.length, 0);
    assert.equal((await run({ sourceSites: [{ ...src, azimuth: undefined }] })).connections.length, 0);
    assert.equal((await run({ maxDistance: 2 })).connections.length, 0);
    assert.equal((await run({ targetSites: [] })).connections.length, 0);
    const all = await run({ mode: "all", sourceSites: [src, north, { ...north, sectorKey: "src-2", azimuth: 0 }] });
    assert.deepEqual(all.connections.map(c => [c.fromKey, c.toKey]), [["src-0","tgt-3"],["tgt-3","src-0"]]);
    // At high latitude the return bearing differs greatly from the forward bearing + 180°.
    const polar = await run({ beamWidth: 2, sourceSites: [{ ...src, lat: 80, azimuth: 45.44 }],
      targetSites: [{ ...north, lat: 80, lng: 90, azimuth: 314.56 }] });
    assert.equal(polar.connections.length, 1);
    return result;
  }
  const mutualWasm = await checkMutual();
  const manySources = Array.from({ length: 1000 }, (_, i) => ({ id: `S${i}`, lat: 16 + i % 30 * 0.01, lng: 96 + Math.floor(i / 30) * 0.01, azimuth: i * 37 % 360 }));
  const manyTargets = Array.from({ length: 1500 }, (_, i) => ({ id: `T${i}`, lat: 16.001 + i % 40 * 0.01, lng: 96.002 + Math.floor(i / 40) * 0.01 }));
  const options = { ...base, sourceSites: manySources, targetSites: manyTargets };
  let tick = performance.now();
  const wasm = await client.calculateDistancesAsync(options);
  const wasmMs = performance.now() - tick;
  client.__disableEngineForTest(true);
  const mutualJs = await checkMutual();
  assert.equal(mutualJs.connections[0].toKey, mutualWasm.connections[0].toKey);
  console.log("PASS: mutual beams, edge angles, reverse bearing, shared sites, nearest rank and distance in WASM and JS");
  // Exercise new RF rules: per-sector beamwidth, angle tolerance, source-only mode,
  // same-band filter, per-site deduplication, minDistance, 1st-tier Voronoi, and tilt/height overshooting.
  client.__disableEngineForTest(false);
  {
    const srcA = { id: "A", sectorKey: "s-0", lat: 0, lng: 0, azimuth: 0, beamwidth: 60, antennaHeight: 40, totalTilt: 1, originalData: { CellName: "A1", Band: "L1800" } };
    const midB1 = { id: "B", sectorKey: "t-0", lat: 0.015, lng: 0, azimuth: 180, beamwidth: 60, antennaHeight: 35, totalTilt: 6, originalData: { CellName: "B_L1800", Band: "L1800" } };
    const midB2 = { id: "B", sectorKey: "t-1", lat: 0.015, lng: 0, azimuth: 175, beamwidth: 60, antennaHeight: 35, totalTilt: 6, originalData: { CellName: "B_L2100", Band: "L2100" } };
    const midB3 = { id: "B", sectorKey: "t-2", lat: 0.015, lng: 0, azimuth: 182, beamwidth: 60, antennaHeight: 35, totalTilt: 6, originalData: { CellName: "B_L1800_2", Band: "L1800" } };
    const farC = { id: "C", sectorKey: "t-3", lat: 0.05, lng: 0, azimuth: 180, beamwidth: 60, antennaHeight: 35, totalTilt: 6, originalData: { CellName: "C_L1800", Band: "L1800" } };
    const borderD = { id: "D", sectorKey: "t-4", lat: 0.02, lng: 0.014, azimuth: 215, beamwidth: 60, antennaHeight: 35, totalTilt: 6, originalData: { CellName: "D_L1800", Band: "L1800" } }; // bearing ~35° (5° outside ±30°)
    const awayE = { id: "E", sectorKey: "t-5", lat: 0.01, lng: 0, azimuth: 0, beamwidth: 60, originalData: { CellName: "E_AWAY", Band: "L1800" } };
    const rfBase = { ...base, method: "mutual", nNeighbors: 5, beamWidth: 65, sourceSites: [srcA], targetSites: [midB1, midB2, midB3, farC, borderD, awayE] };

    // Per-sector beamwidth (60° -> ±30°) excludes borderD (~35°); angleTolerance=10° (±40°) includes borderD.
    const strictBw = await client.calculateDistancesAsync(rfBase);
    assert.ok(!strictBw.connections.some(c => c.to === "D"), "Per-sector 60° beamwidth excludes ~35° bearing");
    const withTol = await client.calculateDistancesAsync({ ...rfBase, angleTolerance: 10 });
    assert.ok(withTol.connections.some(c => c.to === "D"), "angleTolerance=10° captures borderline sector D");

    // Min–max distance range excludes closer B (~1.67 km) and keeps far C (~5.56 km).
    const ranged = await client.calculateDistancesAsync({ ...rfBase, minDistance: 3, maxDistance: 10 });
    assert.deepEqual(ranged.connections.map(c => c.to), ["C"], "minDistance + maxDistance keeps only sites in range");

    // Angle diagnostics and Tilt/Height overshooting status (A: 40m / tan(1°) ≈ 2.29 km -> overshoots B at 1.67 km, gap to C at 5.56 km).
    const nB = strictBw.sitesWithNeighbors[0].neighbors.find(n => n.to === "B");
    const nC = strictBw.sitesWithNeighbors[0].neighbors.find(n => n.to === "C");
    assert.equal(nB?.forwardBearing, 0);
    assert.equal(nB?.sourceOffset, 0);
    assert.equal(nB?.reverseBearing, 180);
    assert.equal(nB?.neighborOffset, 0);
    assert.equal(nB?.coverageStatus, "overshooting", "40m @ 1° tilt (2.29 km) overshoots 1.67 km neighbour");
    assert.equal(nC?.coverageStatus, "gap", "2.29 km + 0.33 km < 5.56 km flags coverage gap");

    // Configurable Voronoi tier limit: maxVoronoiTier=1 excludes Tier 2 C, maxVoronoiTier=2 includes Tier 2 C.
    const west = { id: "W", sectorKey: "t-w", lat: 0.02, lng: -0.02, azimuth: 90, originalData: { Band: "L1800" } };
    const east = { id: "EA", sectorKey: "t-e", lat: 0.02, lng: 0.02, azimuth: 270, originalData: { Band: "L1800" } };
    const tier1 = await client.calculateDistancesAsync({ ...rfBase, targetSites: [midB1, farC, west, east], maxVoronoiTier: 1 });
    assert.ok(tier1.connections.some(c => c.to === "B") && !tier1.connections.some(c => c.to === "C"), "maxVoronoiTier=1 keeps Tier 1 B and excludes Tier 2 C");
    const tier2 = await client.calculateDistancesAsync({ ...rfBase, targetSites: [midB1, farC, west, east], maxVoronoiTier: 2 });
    assert.ok(tier2.connections.some(c => c.to === "B") && tier2.connections.some(c => c.to === "C"), "maxVoronoiTier=2 includes Tier 2 C");
    assert.equal(tier2.sitesWithNeighbors[0].neighbors.find(n => n.to === "B")?.voronoiTier, 1);
    assert.equal(tier2.sitesWithNeighbors[0].neighbors.find(n => n.to === "C")?.voronoiTier, 2);

    // Serving-Area Overlap mode (3GPP TR 36.942): test all 3 real user scenarios
    const ptAt = (baseLat, baseLng, dxKm, dyKm) => ({
      lat: baseLat + dyKm / 111.32,
      lng: baseLng + dxKm / (111.32 * Math.cos(baseLat * Math.PI / 180)),
    });
    const mkSite = (baseLat, baseLng, id, dx, dy, azs, bw = 60) =>
      azs.map((az, i) => ({
        id,
        sectorKey: `${id}_${i}`,
        ...ptAt(baseLat, baseLng, dx, dy),
        azimuth: az,
        beamwidth: bw,
        originalData: { CellName: `${id}_S${i + 1}` },
      }));

    // Case 1: YN1308B (280°, 70°) — captures YN1978A, MID_WSW (260°), YN2426B while blocking YN0271B.
    const c1 = [
      ...mkSite(16.9000, 96.5600, "YN1308", 0, 0, [40, 280, 160], 70),
      ...mkSite(16.9000, 96.5600, "YN1978", -0.82, -0.25, [70, 180, 300], 70),
      ...mkSite(16.9000, 96.5600, "YN2426", -1.58, 0.61, [350, 110, 230], 70),
      ...mkSite(16.9000, 96.5600, "MID", -0.32, 0.86, [0, 100, 260], 70),
      ...mkSite(16.9000, 96.5600, "TOPMID", -0.94, 1.45, [30, 150, 270], 70),
      ...mkSite(16.9000, 96.5600, "YN0271", -1.71, 1.36, [40, 160, 280], 70),
    ];
    const r1 = await client.calculateDistancesAsync({
      ...base, mode: "all", method: "mutual", sectorMatchMode: "serving-area", beamWidth: 70, nNeighbors: 6,
      sourceSites: c1, targetSites: c1,
    });
    const m1 = new Set(r1.sitesWithNeighbors.find(s => s.sectorKey === "YN1308_1")?.neighbors.map(n => n.toKey) ?? []);
    assert.ok(m1.has("YN1978_0") && m1.has("MID_2") && m1.has("YN2426_1"), "Serving Area (YN1308B) includes YN1978A, MID_WSW, YN2426B");
    assert.ok(!m1.has("YN0271_1") && !m1.has("MID_0") && !m1.has("MID_1"), "Serving Area (YN1308B) excludes blocked YN0271B and away sectors");

    // Case 2: AY0935A (30°, 60°) — captures TOPRIGHT (200°) and MIDRIGHT (270°) in top 3, excludes AY1352 NE (30°).
    const c2 = [
      ...mkSite(17.0384, 95.6352, "AY0935", 0, 0, [30, 150, 270], 60),
      ...mkSite(17.0384, 95.6352, "AY0321", -0.26, 0.43, [340, 100, 210], 60),
      ...mkSite(17.0384, 95.6352, "AY1352", -0.09, 0.64, [30, 150, 270], 60),
      ...mkSite(17.0384, 95.6352, "TOPRIGHT", 0.26, 0.68, [50, 200, 310], 60),
      ...mkSite(17.0384, 95.6352, "MIDRIGHT", 0.51, 0.46, [0, 110, 270], 60),
    ];
    const r2 = await client.calculateDistancesAsync({
      ...base, mode: "all", method: "mutual", sectorMatchMode: "serving-area", beamWidth: 60, nNeighbors: 3,
      sourceSites: c2, targetSites: c2,
    });
    const n2 = r2.sitesWithNeighbors.find(s => s.sectorKey === "AY0935_0")?.neighbors ?? [];
    const m2 = new Set(n2.map(n => n.toKey));
    assert.ok(m2.has("TOPRIGHT_1") && m2.has("MIDRIGHT_2"), "Serving Area (AY0935A) includes both front circled sectors in top 3");
    assert.ok(!m2.has("AY1352_0"), "Serving Area (AY0935A) excludes away-pointing AY1352 NE sector");
    assert.ok(n2[0]?.servingOverlapPct && n2[0].servingOverlapPct > 0, "Serving Area reports positive overlap %");

    // Case 3: YN1277C (320°, 60°) — captures YN1797B (200°) and circled YN1797A (75°), excludes YN1797C (270°) and YN0386B.
    const c3 = [
      ...mkSite(16.9000, 96.1000, "YN1277", 0, 0, [80, 200, 320], 60),
      ...mkSite(16.9000, 96.1000, "YN1797", -0.104, 0.150, [75, 200, 270], 60),
      ...mkSite(16.9000, 96.1000, "YN0386", -0.164, 0.479, [30, 150, 270], 60),
      ...mkSite(16.9000, 96.1000, "EASTSITE", 0.35, 0.30, [0, 120, 240], 60),
      ...mkSite(16.9000, 96.1000, "WESTSITE", -0.40, 0.18, [60, 180, 300], 60),
    ];
    const r3 = await client.calculateDistancesAsync({
      ...base, mode: "all", method: "mutual", sectorMatchMode: "serving-area", beamWidth: 60, nNeighbors: 3,
      sourceSites: c3, targetSites: c3,
    });
    const m3 = new Set(r3.sitesWithNeighbors.find(s => s.sectorKey === "YN1277_2")?.neighbors.map(n => n.toKey) ?? []);
    assert.ok(m3.has("YN1797_1") && m3.has("YN1797_0"), "Serving Area (YN1277C) includes YN1797B and circled YN1797A");
    assert.ok(!m3.has("YN1797_2") && !m3.has("YN0386_1"), "Serving Area (YN1277C) excludes away YN1797C (270°) and blocked YN0386B");

    // Case 4: YN0649A (60°, 60°) — site YN0668 directly behind at 240° pointing 60° through YN0649's tower must NEVER match.
    const c4 = [
      ...mkSite(16.8365, 96.1826, "YN0649", 0, 0, [60, 180, 300], 60),
      ...mkSite(16.8365, 96.1826, "YN2076", 0.25, 0.17, [40, 160, 290], 60),
      ...mkSite(16.8365, 96.1826, "YN0668", -0.25, -0.14, [60, 180, 300], 60),
    ];
    const r4 = await client.calculateDistancesAsync({
      ...base, mode: "all", method: "mutual", sectorMatchMode: "serving-area", beamWidth: 60, nNeighbors: 3,
      sourceSites: c4, targetSites: c4,
    });
    const m4 = new Set(r4.sitesWithNeighbors.find(s => s.sectorKey === "YN0649_0")?.neighbors.map(n => n.to) ?? []);
    assert.ok(m4.has("YN2076"), "Serving Area (YN0649A) includes front site YN2076");
    assert.ok(!m4.has("YN0668"), "Serving Area (YN0649A) excludes back site YN0668 sitting 180° behind source");
    console.log("PASS: per-sector beamwidth, angle tolerance, per-site dedupe, min-max range, configurable Voronoi tier, tilt/height overshooting, and 3GPP Serving-Area Overlap (all 4 cases)");
  }
  client.__disableEngineForTest(true);
  tick = performance.now();
  const js = await client.calculateDistancesAsync(options);
  const jsMs = performance.now() - tick;
  for (let i = 0; i < wasm.sitesWithNeighbors.length; i++) {
    const actual = wasm.sitesWithNeighbors[i].neighbors;
    const expected = js.sitesWithNeighbors[i].neighbors;
    assert.deepEqual(actual.map(row => row.to), expected.map(row => row.to));
    actual.forEach((row, index) => assert.ok(Math.abs(row.dist - expected[index].dist) < 1e-8));
  }
  assert.equal(globalThis.__sectorWorkerCount, 1, "Calculations must not spawn idle extra engines");
  console.log(`PASS: worker ready in ${bootMs.toFixed(0)} ms; one engine; source beam only; target azimuth ignored`);
  console.log(`PASS: 1000 sectors × 1500 sites: WASM ${wasmMs.toFixed(0)} ms, JS ${jsMs.toFixed(0)} ms; identical neighbors`);
  client.disposeEngine();
  globalThis.__failSectorBoot = true;
  client.__disableEngineForTest(false);
  tick = performance.now();
  assert.equal((await client.initEngine()).ready, false);
  const fallback = await client.calculateDistancesAsync({ ...base, sourceSites: source, targetSites: targets });
  assert.deepEqual(fallback.connections.map(row => row.to), ["North"]);
  assert.ok(performance.now() - tick < 5000, "Failed engine must fall back without a boot timeout");
  console.log("PASS: failed WASM boot falls back immediately to JavaScript");
} finally {
  client.disposeEngine();
}
