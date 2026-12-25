import { getSectorName } from "./sectorName";
import type {
  CalcMode,
  CalcMethod,
  CalculatedData,
  Connection,
  CoverageStatus,
  DistanceOperator,
  DistanceUnit,
  NeighborResult,
  SectorMatchMode,
  Site,
  SiteWithNeighbors,
} from "@/types";
import {
  engineCalcRange,
  engineSetup,
} from "./engine";
import {
  buildDelaunayAdjacency,
  computeDelaunay,
  getDelaunayNeighborsNLayers,
} from "./voronoi";

/**
 * Haversine great-circle distance between two lat/lon points in kilometers.
 */
export function haversine(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371; // Earth radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export function getUnitMultiplier(unit: DistanceUnit): number {
  switch (unit) {
    case "m":
      return 1000;
    case "ft":
      return 3280.84;
    case "mi":
      return 0.621371;
    case "km":
    default:
      return 1;
  }
}

/**
 * Forward azimuth (bearing) from (lat1,lon1) to (lat2,lon2), degrees clockwise
 * from north. This is the standard atan2-based great-circle initial bearing.
 */
export function bearingToSite(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const lat1r = (lat1 * Math.PI) / 180;
  const lat2r = (lat2 * Math.PI) / 180;
  const y = Math.sin(dLon) * Math.cos(lat2r);
  const x =
    Math.cos(lat1r) * Math.sin(lat2r) -
    Math.sin(lat1r) * Math.cos(lat2r) * Math.cos(dLon);
  const deg = (Math.atan2(y, x) * 180) / Math.PI;
  return (deg + 360) % 360;
}

/**
 * Smallest angular difference between two headings in degrees, in [0,180].
 */
export function angleDiff(a: number, b: number): number {
  let d = Math.abs(a - b) % 360;
  if (d > 180) d = 360 - d;
  return d;
}

/**
 * Whether a target at the given bearing lies inside a sector's beam:
 * |bearing - azimuth| <= beamwidth / 2.
 */
export function inBeam(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  azimuth: number | undefined,
  beamWidth: number,
): boolean {
  if (azimuth === undefined || !isFinite(azimuth) || beamWidth <= 0 || beamWidth >= 360) {
    return true;
  }
  return angleDiff(bearingToSite(lat1, lon1, lat2, lon2), azimuth) <= beamWidth / 2;
}

/** Distances at or below this are treated as "the same place". */
const ZERO_EPS = 1e-6;

/** Coordinates of the candidate sites, in flat arrays for a tight scan loop. */
interface TargetCoords {
  lat: Float64Array;
  lon: Float64Array;
  cosLat: Float64Array;
}

function toTargetCoords(sites: Site[]): TargetCoords {
  const n = sites.length;
  const lat = new Float64Array(n);
  const lon = new Float64Array(n);
  const cosLat = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const l = sites[i].lat;
    lat[i] = l;
    lon[i] = sites[i].lng;
    cosLat[i] = Math.cos((l * Math.PI) / 180);
  }
  return { lat, lon, cosLat };
}

/**
 * Whether a distance passes the max-distance filter.
 *
 * `maxDistance === null` (no limit) short-circuits to true, so the common case
 * never evaluates an operator per candidate.
 */
function passesMaxDistance(
  dist: number,
  maxDistance: number | null,
  op: DistanceOperator,
): boolean {
  if (maxDistance === null || isNaN(maxDistance)) return true;
  switch (op) {
    case "<":
      return dist < maxDistance;
    case "<=":
      return dist <= maxDistance;
    case ">":
      return dist > maxDistance;
    case ">=":
      return dist >= maxDistance;
    case "=":
      return dist === maxDistance;
    default:
      return true;
  }
}

/**
 * Main-lobe ground footprint distance in kilometers from antenna height (m)
 * and downtilt angle (degrees): d = (h / 1000) / tan(tilt).
 */
export function computeFootprintKm(
  antennaHeight?: number,
  totalTilt?: number,
): number | undefined {
  if (
    antennaHeight === undefined ||
    totalTilt === undefined ||
    !Number.isFinite(antennaHeight) ||
    !Number.isFinite(totalTilt) ||
    antennaHeight <= 0
  ) {
    return undefined;
  }
  const tilt = Math.abs(totalTilt);
  if (tilt <= 0.05 || tilt >= 89) return undefined;
  return (antennaHeight / 1000) / Math.tan((tilt * Math.PI) / 180);
}

/**
 * Compare main-lobe ground footprints against inter-site distance (all in same unit).
 */
export function evaluateCoverageStatus(
  dist: number,
  sourceFootprint?: number,
  neighborFootprint?: number,
): CoverageStatus | undefined {
  if (sourceFootprint === undefined || !Number.isFinite(sourceFootprint) || dist <= 0) {
    return undefined;
  }
  if (sourceFootprint > dist) return "overshooting";
  if (neighborFootprint !== undefined && Number.isFinite(neighborFootprint)) {
    if (sourceFootprint + neighborFootprint < dist) return "gap";
    return "balanced";
  }
  if (sourceFootprint < dist * 0.45) return "gap";
  return "balanced";
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function enrichNeighborResult(
  source: Site,
  target: Site,
  base: NeighborResult,
  multiplier: number,
  tierMap?: Map<string, number>,
): NeighborResult {
  const fwd = bearingToSite(source.lat, source.lng, target.lat, target.lng);
  const rev = bearingToSite(target.lat, target.lng, source.lat, source.lng);
  const sourceOffset =
    source.azimuth !== undefined && Number.isFinite(source.azimuth)
      ? round1(angleDiff(fwd, source.azimuth))
      : undefined;
  const neighborOffset =
    target.azimuth !== undefined && Number.isFinite(target.azimuth)
      ? round1(angleDiff(rev, target.azimuth))
      : undefined;

  const srcFpKm = computeFootprintKm(source.antennaHeight, source.totalTilt);
  const tgtFpKm = computeFootprintKm(target.antennaHeight, target.totalTilt);
  const sourceFootprint = srcFpKm !== undefined ? srcFpKm * multiplier : undefined;
  const neighborFootprint = tgtFpKm !== undefined ? tgtFpKm * multiplier : undefined;
  const coverageStatus = evaluateCoverageStatus(base.dist, sourceFootprint, neighborFootprint);
  const voronoiTier = tierMap?.get(target.id);

  return {
    ...base,
    forwardBearing: round1(fwd),
    ...(sourceOffset !== undefined && { sourceOffset }),
    reverseBearing: round1(rev),
    ...(neighborOffset !== undefined && { neighborOffset }),
    ...(voronoiTier !== undefined && { voronoiTier }),
    ...(sourceFootprint !== undefined && { sourceFootprint }),
    ...(neighborFootprint !== undefined && { neighborFootprint }),
    ...(coverageStatus !== undefined && { coverageStatus }),
  };
}

function sectorResult(target: Site, index: number, dist: number): NeighborResult {
  return {
    to: target.id,
    toKey: target.sectorKey ?? `tgt-${index}`,
    toSector: getSectorName(target) ?? `Sector ${index + 1}`,
    toAzimuth: target.azimuth,
    dist,
  };
}

interface BruteForceExtra {
  angleTolerance?: number;
  allowedTargetSiteIds?: Map<string, number>;
  minDistance?: number | null;
}

/** Scan once and keep the nearest qualifying candidates in a sorted window. */
function bruteForceNeighbors(
  s1: Site,
  hasTarget: boolean,
  excludeZero: boolean,
  maxDistance: number | null,
  distanceOp: DistanceOperator,
  multiplier: number,
  k: number,
  target: TargetCoords,
  targetIds: string[],
  beamWidth: number,
  targetSectors?: Site[],
  extra?: BruteForceExtra,
): NeighborResult[] {
  const angleTolerance = Math.max(0, extra?.angleTolerance ?? 0);
  const allowedSiteIds = extra?.allowedTargetSiteIds;
  const minDistance = extra?.minDistance ?? null;

  if (targetSectors && !Number.isFinite(s1.azimuth)) return [];

  const { lat, lon, cosLat } = target;
  const n = lat.length;
  const azimuth = s1.azimuth;

  // Same expressions, in the same order, as `haversine` above, so the distances
  // this produces are bit-for-bit what the old implementation produced.
  const lat1rad = (s1.lat * Math.PI) / 180;
  const cosLat1 = Math.cos(lat1rad);
  const minKmPerLatDeg = 111.1949 * multiplier;

  const effBeamWidth =
    s1.beamwidth !== undefined && isFinite(s1.beamwidth) && s1.beamwidth > 0
      ? s1.beamwidth
      : beamWidth;
  const halfBeam = effBeamWidth / 2 + angleTolerance;
  const hasBeam =
    effBeamWidth > 0 && halfBeam < 180 && azimuth !== undefined && isFinite(azimuth);

  const bestDist = new Float64Array(k);
  const bestIdx = new Int32Array(k);
  let filled = 0;

  for (let j = 0; j < n; j++) {
    if (!hasTarget && targetIds[j] === s1.id) continue;
    if (allowedSiteIds && !allowedSiteIds.has(targetIds[j])) continue;

    // Fast meridian bound: great-circle distance is strictly >= R * |deltaLat|.
    // Once the window is filled, skip trigonometry if candidate cannot beat bestDist[k-1].
    if (filled === k && Math.abs(lat[j] - s1.lat) * minKmPerLatDeg >= bestDist[k - 1]) {
      continue;
    }

    // Sector filter: only keep candidates pointing into the beam. Checked after
    // the cheap latitude bound but before the full distance trigonometry.
    if (
      hasBeam &&
      angleDiff(bearingToSite(s1.lat, s1.lng, lat[j], lon[j]), azimuth) > halfBeam
    ) {
      continue;
    }

    if (targetSectors) {
      const tgt = targetSectors[j];
      const reverseAzimuth = tgt.azimuth;
      const tgtBw =
        tgt.beamwidth !== undefined && isFinite(tgt.beamwidth) && tgt.beamwidth > 0
          ? tgt.beamwidth
          : beamWidth;
      const tgtHalfBeam = tgtBw / 2 + angleTolerance;
      if (
        reverseAzimuth === undefined ||
        !Number.isFinite(reverseAzimuth) ||
        (tgtHalfBeam < 180 && angleDiff(bearingToSite(lat[j], lon[j], s1.lat, s1.lng), reverseAzimuth) > tgtHalfBeam)
      ) {
        continue;
      }
    }

    const dLat = ((lat[j] - s1.lat) * Math.PI) / 180;
    const dLon = ((lon[j] - s1.lng) * Math.PI) / 180;
    const sLat = Math.sin(dLat / 2);
    const sLon = Math.sin(dLon / 2);
    const a =
      sLat * sLat +
      cosLat1 *
        cosLat[j] *
        sLon *
        sLon;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    const dist = 6371 * c * multiplier;
    if (excludeZero && dist <= ZERO_EPS) continue;
    if (minDistance !== null && isFinite(minDistance) && dist < minDistance) continue;
    if (!passesMaxDistance(dist, maxDistance, distanceOp)) continue;

    if (filled === k) {
      // Equal distances keep the earlier candidate, matching the stable sort
      // of the full candidate list this replaced.
      if (dist >= bestDist[k - 1]) continue;
    }
    let p = filled < k ? filled : k - 1;
    while (p > 0 && bestDist[p - 1] > dist) {
      bestDist[p] = bestDist[p - 1];
      bestIdx[p] = bestIdx[p - 1];
      p--;
    }
    bestDist[p] = dist;
    bestIdx[p] = j;
    if (filled < k) filled++;
  }

  const out: NeighborResult[] = [];
  for (let p = 0; p < filled; p++) {
    const index = bestIdx[p];
    out.push(targetSectors
      ? sectorResult(targetSectors[index], index, bestDist[p])
      : { to: targetIds[index], dist: bestDist[p] });
  }
  return out;
}

export interface CalculationOptions {
  mode: CalcMode;
  method: CalcMethod;
  sourceSites: Site[];
  targetSites: Site[];
  nNeighbors: number;
  voronoiLayers: number;
  /** Sector beam width in degrees (used when method === "sector" or "mutual"). */
  beamWidth: number;
  unit: DistanceUnit;
  excludeZero: boolean;
  minDistance?: number | null;
  maxDistance: number | null;
  distanceOp: DistanceOperator;
  /** Sector matching strategy in mutual/sector-to-sector mode. */
  sectorMatchMode?: SectorMatchMode;
  /** Extra tolerance degrees added to half-beamwidth on both ends. */
  angleTolerance?: number;
  /** Optional maximum Voronoi/Delaunay tier hop limit (e.g. 1, 2, 3); null = default. */
  maxVoronoiTier?: number | null;
  onProgress?: (progress: number) => void;
}

interface VoronoiPoint {
  id: string;
  lat: number;
  lng: number;
}

/**
 * Compute Voronoi/Delaunay N-layer adjacency for the first `sourceCount` points
 * of `points`, using Go/WASM when available and falling back to JS Bowyer-Watson.
 */
async function computeVoronoiLayersAsync(
  points: VoronoiPoint[],
  sourceCount: number,
  maxLayers: number,
): Promise<{ layers: Map<number, number>[]; minDistKm: Float64Array }> {
  const n = points.length;
  const count = Math.min(sourceCount, n);
  const layers: Map<number, number>[] = Array.from({ length: count }, () => new Map());
  const minDistKm = new Float64Array(count);
  minDistKm.fill(Infinity);
  if (n < 3 || count === 0 || maxLayers < 1) {
    return { layers, minDistKm };
  }

  const ids = points.map((p) => p.id);
  const lats = points.map((p) => p.lat);
  const lons = points.map((p) => p.lng);
  const ok = await engineSetup({
    sourceIds: ids,
    sourceLat: lats,
    sourceLon: lons,
    hasTarget: false,
    nNeighbors: 1,
    voronoiLayers: maxLayers,
    unit: "km",
    method: "voronoi",
    excludeZero: false,
    maxDistance: null,
    distanceOp: "<=",
  }).catch(() => false);

  if (ok) {
    const idOf = (i: number) => ids[i] ?? "";
    const CHUNK = 1000;
    let failed = false;
    for (let start = 0; start < count; start += CHUNK) {
      const end = Math.min(start + CHUNK, count);
      const range = await engineCalcRange(idOf, start, end);
      if (!range) {
        failed = true;
        break;
      }
      for (let i = 0; i < end - start; i++) {
        const map = layers[start + i];
        let minD = Infinity;
        const row = range.rows[i];
        for (let r = 0; r < row.length; r++) {
          const item = row[r];
          if (item.index === start + i) continue;
          map.set(item.index, item.layer || 1);
          if (item.dist > ZERO_EPS && item.dist < minD) minD = item.dist;
        }
        minDistKm[start + i] = minD;
      }
    }
    if (!failed) {
      return { layers, minDistKm };
    }
    for (let i = 0; i < count; i++) {
      layers[i].clear();
      minDistKm[i] = Infinity;
    }
  }

  // JS Bowyer-Watson fallback
  const pts2d = points.map((p) => ({ x: p.lng, y: p.lat }));
  const triangles = computeDelaunay(pts2d);
  const adj = buildDelaunayAdjacency(triangles);
  for (let i = 0; i < count; i++) {
    let layerMap = getDelaunayNeighborsNLayers(triangles, i, maxLayers, adj);
    if (layerMap.size === 0) {
      let bestIdx = -1;
      let bestD = Infinity;
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        const d = haversine(lats[i], lons[i], lats[j], lons[j]);
        if (d < bestD) {
          bestD = d;
          bestIdx = j;
        }
      }
      if (bestIdx >= 0) {
        layerMap = getDelaunayNeighborsNLayers(triangles, bestIdx, maxLayers, adj);
      }
    }
    const map = layers[i];
    let minD = Infinity;
    layerMap.forEach((layer, idx) => {
      if (idx === i) return;
      map.set(idx, layer);
      const d = haversine(lats[i], lons[i], lats[idx], lons[idx]);
      if (d > ZERO_EPS && d < minD) minD = d;
    });
    minDistKm[i] = minD;
  }
  return { layers, minDistKm };
}

/**
 * 3GPP TR 36.942 horizontal antenna pattern effective distance:
 *   A(θ) = min(12 * (θ / HPBW)^2, 20 dB)
 *   d_eff = d * 10^(A(θ) / 35)   (path-loss exponent γ = 3.5)
 */
function rfEffectiveDist(dKm: number, offDeg: number, hpbw: number): number {
  const ratio = offDeg / Math.max(hpbw, 10);
  const attenDb = Math.min(12 * ratio * ratio, 20);
  return Math.max(dKm, 0.01) * Math.pow(10, attenDb / 35);
}

/**
 * Asynchronously calculates distances in chunks to keep the UI responsive.
 */
export function calculateDistancesAsync(
  opts: CalculationOptions,
): Promise<CalculatedData> {
  return new Promise((resolve) => {
    const {
      mode,
      method,
      sourceSites,
      targetSites,
      nNeighbors,
      voronoiLayers,
      beamWidth,
      unit,
      excludeZero,
      minDistance = null,
      maxDistance,
      distanceOp,
      sectorMatchMode = "mutual",
      angleTolerance = 0,
      maxVoronoiTier = null,
      onProgress,
    } = opts;

    if (!sourceSites.length) {
      resolve({ sitesWithNeighbors: [], allSites: [], connections: [] });
      return;
    }

    const mutual = method === "mutual";
    const hasTarget = mode === "pairwise" && (mutual || targetSites.length > 0);
    const rawTargets = hasTarget ? targetSites : sourceSites;

    // Build unified list of all sites (deduplicated by site id).
    // In Source & Target (pairwise) mode, candidate targets include both unique
    // source sites and target sites so each source sector finds the nearest
    // sites across the combined network (source + target).
    const allSitesMap = new Map<string, Site>();
    sourceSites.forEach((s) => allSitesMap.set(s.id, { ...s, isSource: true }));
    if (hasTarget) {
      rawTargets.forEach((s) => {
        if (!allSitesMap.has(s.id)) {
          allSitesMap.set(s.id, { ...s, isTarget: true, isSource: false });
        } else {
          allSitesMap.get(s.id)!.isTarget = true;
        }
      });
    } else {
      Array.from(allSitesMap.values()).forEach((s) => (s.isTarget = true));
    }
    const unifiedAllSites = Array.from(allSitesMap.values());
    // Keep one map marker per site, but rank individual cells in mutual mode.
    const candidateTargets = mutual ? rawTargets : unifiedAllSites;
    const engineHasTarget = hasTarget || candidateTargets.length !== sourceSites.length;

    if (!sourceSites.length || !candidateTargets.length || nNeighbors < 1) {
      resolve({
        sitesWithNeighbors: sourceSites.map((s) => ({ ...s, neighbors: [] })),
        allSites: unifiedAllSites,
        connections: [],
      });
      return;
    }

    const multiplier = getUnitMultiplier(unit);

    const finalizeSites = (processedSites: SiteWithNeighbors[]) => {
      if (onProgress) onProgress(95);

      const conns: Connection[] = [];
      const added = new Set<string>();

      if (method !== "voronoi") {
        processedSites.forEach((s) => {
          const fromKey = s.sectorKey ?? s.id;
          (s.neighbors || []).forEach((n) => {
            const pair = `${fromKey}|${n.toKey ?? n.to}`;
            if (!added.has(pair)) {
              added.add(pair);
              conns.push({ from: s.id, fromKey, to: n.to, ...(n.toKey && { toKey: n.toKey }), distance: n.dist });
            }
          });
        });

        const neighborIds = new Set<string>();
        processedSites.forEach((s) => {
          s.neighbors?.forEach((n) => neighborIds.add(n.to));
        });

        unifiedAllSites.forEach((s) => {
          if (neighborIds.has(s.id)) {
            s.isNeighbor = true;
          }
        });
      }

      if (onProgress) onProgress(100);

      resolve({
        sitesWithNeighbors: processedSites,
        allSites: unifiedAllSites,
        connections: conns,
      });
    };

    const tierLimit =
      maxVoronoiTier !== null && Number.isFinite(maxVoronoiTier) && maxVoronoiTier >= 1
        ? Math.floor(maxVoronoiTier)
        : null;

    // Serving-Area Overlap mode (Traffic Takeover): samples the source sector's
    // actual beam wedge out to its Voronoi handover boundary and finds which
    // neighbour sectors dominate each point using 3GPP TR 36.942 horizontal
    // attenuation + path loss, naturally blocking far-behind and away-facing sectors.
    if (mutual && sectorMatchMode === "serving-area") {
      void (async () => {
        const searchTier = tierLimit ?? 2;
        if (onProgress) onProgress(5);

        // 1. Precompute site-level Voronoi tiers for all unique source sites.
        const siteTierMapById = new Map<string, Map<string, number>>();
        if (unifiedAllSites.length >= 3) {
          const srcSiteSet = new Set(sourceSites.map((s) => s.id));
          const orderedSites: VoronoiPoint[] = [];
          for (let i = 0; i < unifiedAllSites.length; i++) {
            if (srcSiteSet.has(unifiedAllSites[i].id)) orderedSites.push(unifiedAllSites[i]);
          }
          const srcSiteCount = orderedSites.length;
          for (let i = 0; i < unifiedAllSites.length; i++) {
            if (!srcSiteSet.has(unifiedAllSites[i].id)) orderedSites.push(unifiedAllSites[i]);
          }
          const { layers } = await computeVoronoiLayersAsync(
            orderedSites,
            srcSiteCount,
            Math.max(searchTier, 2),
          );
          for (let i = 0; i < srcSiteCount; i++) {
            const byId = new Map<string, number>();
            layers[i].forEach((tier, idx) => {
              byId.set(orderedSites[idx].id, tier);
            });
            siteTierMapById.set(orderedSites[i].id, byId);
          }
        }

        if (onProgress) onProgress(30);

        // 2. Group candidate target sectors per site into unique (azimuth, beamwidth)
        // slots so multi-band co-located cells share identical RF overlap scores cleanly.
        interface TargetSectorSlot {
          azimuth: number;
          beamwidth: number;
          targetIndices: number[];
        }
        interface TargetSiteBucket {
          id: string;
          lat: number;
          lng: number;
          slots: TargetSectorSlot[];
        }
        const targetBucketBySite = new Map<string, TargetSiteBucket>();
        for (let j = 0; j < candidateTargets.length; j++) {
          const t = candidateTargets[j];
          if (t.azimuth === undefined || !Number.isFinite(t.azimuth)) continue;
          let bucket = targetBucketBySite.get(t.id);
          if (!bucket) {
            bucket = { id: t.id, lat: t.lat, lng: t.lng, slots: [] };
            targetBucketBySite.set(t.id, bucket);
          }
          const azNorm = Math.round(((t.azimuth % 360) + 360) % 360) % 360;
          const bwVal =
            t.beamwidth !== undefined && isFinite(t.beamwidth) && t.beamwidth > 0
              ? t.beamwidth
              : beamWidth;
          let slot = bucket.slots.find(
            (sl) => Math.abs(sl.azimuth - azNorm) < 0.5 && Math.abs(sl.beamwidth - bwVal) < 0.5,
          );
          if (!slot) {
            slot = { azimuth: t.azimuth, beamwidth: bwVal, targetIndices: [] };
            bucket.slots.push(slot);
          }
          slot.targetIndices.push(j);
        }

        const allOtherSiteIds = unifiedAllSites.map((s) => s.id);
        const siteObjById = new Map<string, Site>();
        for (let i = 0; i < unifiedAllSites.length; i++) {
          siteObjById.set(unifiedAllSites[i].id, unifiedAllSites[i]);
        }

        // 3. Evaluate serving-area overlap per source sector.
        const processedSites: SiteWithNeighbors[] = [];
        const tol = Math.max(0, angleTolerance);
        const N_ANGLES = 11;
        const N_STEPS = 8;
        const RAD = Math.PI / 180;
        const total = sourceSites.length;

        // Cache projected nearby sites per source site ID so multi-sector towers reuse them.
        interface LocalNeighborSite {
          id: string;
          x: number;
          y: number;
          bearing: number;
          tier: number;
          slots: TargetSectorSlot[];
        }
        const localNeighborsCache = new Map<string, LocalNeighborSite[]>();

        const getLocalNeighbors = (src: Site): LocalNeighborSite[] => {
          const cached = localNeighborsCache.get(src.id);
          if (cached) return cached;
          const cosLat = Math.max(0.01, Math.cos(src.lat * RAD));
          const kx = 111.32 * cosLat;
          const ky = 111.32;
          const tierMap = siteTierMapById.get(src.id);
          const list: LocalNeighborSite[] = [];
          const pushNeighbor = (id: string, tier: number) => {
            const site = siteObjById.get(id);
            if (!site) return;
            const bucket = targetBucketBySite.get(id);
            const x = (site.lng - src.lng) * kx;
            const y = (site.lat - src.lat) * ky;
            const bearing = ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
            list.push({
              id,
              x,
              y,
              bearing,
              tier,
              slots: bucket?.slots ?? [],
            });
          };
          if (tierMap && tierMap.size > 0) {
            tierMap.forEach((tier, id) => {
              if (id === src.id) return;
              if (tierLimit !== null && tier > tierLimit) return;
              pushNeighbor(id, tier);
            });
          } else {
            for (let i = 0; i < allOtherSiteIds.length; i++) {
              const id = allOtherSiteIds[i];
              if (id === src.id) continue;
              pushNeighbor(id, 1);
            }
          }
          localNeighborsCache.set(src.id, list);
          return list;
        };

        for (let i = 0; i < total; i++) {
          const s1 = sourceSites[i];
          const srcWithKey = s1.sectorKey ? s1 : { ...s1, sectorKey: `src-${i}` };
          if (s1.azimuth === undefined || !Number.isFinite(s1.azimuth)) {
            processedSites.push({ ...srcWithKey, neighbors: [] });
            continue;
          }

          const localSites = getLocalNeighbors(s1);
          if (localSites.length === 0) {
            processedSites.push({ ...srcWithKey, neighbors: [] });
            continue;
          }

          const effBeamWidth =
            s1.beamwidth !== undefined && isFinite(s1.beamwidth) && s1.beamwidth > 0
              ? s1.beamwidth
              : beamWidth;
          const halfBeam = Math.min(180, effBeamWidth / 2 + tol);

          // Precompute nearest-site distance fallback and forward-hemisphere mask
          // so sites sitting behind the source sector (>90° off boresight) never
          // shoot through the source tower to win points in front of it.
          let fallbackDist = Infinity;
          const isForwardSite = new Uint8Array(localSites.length);
          for (let ls = 0; ls < localSites.length; ls++) {
            const d = Math.hypot(localSites[ls].x, localSites[ls].y);
            if (d > ZERO_EPS && d < fallbackDist) fallbackDist = d;
            if (angleDiff(localSites[ls].bearing, s1.azimuth) <= 90) {
              isForwardSite[ls] = 1;
            }
          }
          if (!isFinite(fallbackDist)) fallbackDist = 1;

          // Score each (siteIndex, slotIndex) by weighted serving-area share.
          const slotWeights = new Map<number, number>();
          let totalWeight = 0;

          for (let ai = 0; ai < N_ANGLES; ai++) {
            const fracA = -1 + (2 * ai) / (N_ANGLES - 1);
            const theta = (((s1.azimuth + fracA * halfBeam) % 360) + 360) % 360;
            const ux = Math.sin(theta * RAD);
            const uy = Math.cos(theta * RAD);

            // Exact Voronoi boundary distance along ray theta from source tower.
            let voronoiT = Infinity;
            for (let ls = 0; ls < localSites.length; ls++) {
              const os = localSites[ls];
              const dot = os.x * ux + os.y * uy;
              if (dot > 1e-9) {
                const t = (os.x * os.x + os.y * os.y) / (2 * dot);
                if (t < voronoiT) voronoiT = t;
              }
            }
            if (!isFinite(voronoiT)) voronoiT = fallbackDist;
            // Cap edge-of-network rays to avoid sampling infinitely far into empty space.
            if (voronoiT > fallbackDist * 4) voronoiT = fallbackDist * 4;

            const maxR = voronoiT * 1.65;
            const w = 1 - 0.25 * Math.abs(fracA);

            for (let si = 1; si <= N_STEPS; si++) {
              const fracR = si / N_STEPS;
              const r = maxR * (0.2 + 0.8 * fracR);
              const px = ux * r;
              const py = uy * r;
              totalWeight += w;

              let bestSiteIdx = -1;
              let bestSlotIdx = -1;
              let bestEff = Infinity;

              for (let ls = 0; ls < localSites.length; ls++) {
                if (!isForwardSite[ls]) continue;
                const os = localSites[ls];
                if (os.slots.length === 0) continue;
                const dx = px - os.x;
                const dy = py - os.y;
                const d = Math.hypot(dx, dy);
                if (d > bestEff) continue; // lower bound since attenuation >= 0 dB
                const brg = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;

                for (let sl = 0; sl < os.slots.length; sl++) {
                  const slot = os.slots[sl];
                  const off = angleDiff(brg, slot.azimuth);
                  if (off > 105) continue; // exclude true back-lobe (>105° behind antenna)
                  const ed = rfEffectiveDist(d, off, slot.beamwidth + 2 * tol);
                  if (ed < bestEff) {
                    bestEff = ed;
                    bestSiteIdx = ls;
                    bestSlotIdx = sl;
                  }
                }
              }

              if (bestSiteIdx >= 0) {
                const code = bestSiteIdx * 1024 + bestSlotIdx;
                slotWeights.set(code, (slotWeights.get(code) ?? 0) + w);
              }
            }
          }

          interface OverlapEntry {
            targetIdx: number;
            dist: number;
            tier: number;
            overlapPct: number;
            revOff: number;
          }
          const entries: OverlapEntry[] = [];
          const tierMap = siteTierMapById.get(s1.id);

          slotWeights.forEach((weight, code) => {
            const pct = totalWeight > 0 ? Math.round((weight / totalWeight) * 100) : 0;
            if (pct < 2) return;
            const ls = Math.floor(code / 1024);
            const sl = code % 1024;
            const os = localSites[ls];
            const slot = os.slots[sl];
            for (let t = 0; t < slot.targetIndices.length; t++) {
              const tgtIdx = slot.targetIndices[t];
              const tgt = candidateTargets[tgtIdx];
              const dist = haversine(s1.lat, s1.lng, tgt.lat, tgt.lng) * multiplier;
              if (excludeZero && dist <= ZERO_EPS) continue;
              if (minDistance !== null && isFinite(minDistance) && dist < minDistance) continue;
              if (!passesMaxDistance(dist, maxDistance, distanceOp)) continue;

              const revBearing = bearingToSite(tgt.lat, tgt.lng, s1.lat, s1.lng);
              const revOff =
                tgt.azimuth !== undefined && Number.isFinite(tgt.azimuth)
                  ? angleDiff(revBearing, tgt.azimuth)
                  : 180;
              entries.push({
                targetIdx: tgtIdx,
                dist,
                tier: tierMap?.get(tgt.id) ?? os.tier,
                overlapPct: pct,
                revOff,
              });
            }
          });

          // Rank strongest serving-area overlap first (highest traffic-takeover impact).
          entries.sort((a, b) =>
            b.overlapPct !== a.overlapPct
              ? b.overlapPct - a.overlapPct
              : a.dist !== b.dist
                ? a.dist - b.dist
                : a.tier - b.tier,
          );

          const top = entries.slice(0, nNeighbors);
          const neighbors: NeighborResult[] = top.map((entry) => {
            const tgt = candidateTargets[entry.targetIdx];
            const tierOverride = new Map<string, number>([[tgt.id, entry.tier]]);
            return {
              ...enrichNeighborResult(
                s1,
                tgt,
                sectorResult(tgt, entry.targetIdx, entry.dist),
                multiplier,
                tierOverride,
              ),
              servingOverlapPct: entry.overlapPct,
            };
          });

          processedSites.push({ ...srcWithKey, neighbors });
          if (onProgress && (i % 100 === 0 || i === total - 1)) {
            onProgress(30 + Math.round(((i + 1) / total) * 60));
          }
        }

        finalizeSites(processedSites);
      })();
      return;
    }

    // The unified point list is needed by both the engine (it returns indices
    // into it) and the JavaScript fallback. The triangulation, though, is only
    // needed by the fallback: Bowyer-Watson is O(n^2), so building it eagerly
    // froze the main thread for tens of seconds on large datasets even though
    // the engine was about to do the work in wasm. It is built on first use
    // instead, and the engine index it does not need is built right away.
    let voronoiAllPts: Site[] | null = null;
    let voronoiTriangles: ReturnType<typeof computeDelaunay> | null = null;
    let voronoiAdjacency: Map<number, number[]> | null = null;

    const computeVoronoiTiers =
      tierLimit !== null || (mutual && unifiedAllSites.length >= 3 && unifiedAllSites.length <= 5000);

    if (method === "voronoi" || computeVoronoiTiers) {
      voronoiAllPts = unifiedAllSites;
    }

    const ensureTriangulation = () => {
      if (voronoiTriangles && voronoiAdjacency) return;
      const pts = voronoiAllPts!.map((t) => ({ x: t.lng, y: t.lat }));
      voronoiTriangles = computeDelaunay(pts);
      voronoiAdjacency = buildDelaunayAdjacency(voronoiTriangles);
    };

    const siteTierCache = new Map<string, Map<string, number>>();
    const engineIndexOf = new Map<string, number>();
    if (voronoiAllPts) {
      voronoiAllPts.forEach((s, i) => engineIndexOf.set(s.id, i));
    }

    // Precompute site-level Voronoi tiers using Go/WASM when tierLimit is active
    // or for large datasets (> 1500 sites), avoiding O(n^2) JS triangulation.
    const siteTiersPrecomputed = (async () => {
      if (!computeVoronoiTiers || !voronoiAllPts || voronoiAllPts.length < 3) return;
      if (voronoiAllPts.length <= 1500 && tierLimit === null) return;
      const maxHops = tierLimit ?? 6;
      const uniqueSrcSiteIds = Array.from(new Set(sourceSites.map((s) => s.id)));
      const srcSiteSet = new Set(uniqueSrcSiteIds);
      const orderedPts: VoronoiPoint[] = [];
      for (let i = 0; i < voronoiAllPts.length; i++) {
        if (srcSiteSet.has(voronoiAllPts[i].id)) orderedPts.push(voronoiAllPts[i]);
      }
      const srcSiteCount = orderedPts.length;
      for (let i = 0; i < voronoiAllPts.length; i++) {
        if (!srcSiteSet.has(voronoiAllPts[i].id)) orderedPts.push(voronoiAllPts[i]);
      }
      const { layers } = await computeVoronoiLayersAsync(orderedPts, srcSiteCount, maxHops);
      for (let i = 0; i < srcSiteCount; i++) {
        const byId = new Map<string, number>();
        layers[i].forEach((tier, idx) => {
          byId.set(orderedPts[idx].id, tier);
        });
        siteTierCache.set(orderedPts[i].id, byId);
      }
    })();

    const getSiteTierMap = (siteId: string): Map<string, number> | undefined => {
      if (!computeVoronoiTiers || !voronoiAllPts || voronoiAllPts.length < 3) return undefined;
      const cached = siteTierCache.get(siteId);
      if (cached) return cached;
      const idx = engineIndexOf.get(siteId);
      if (idx === undefined) return undefined;
      ensureTriangulation();
      const maxHops = tierLimit ?? 10;
      const layerMap = getDelaunayNeighborsNLayers(
        voronoiTriangles!,
        idx,
        maxHops,
        voronoiAdjacency!,
      );
      const byId = new Map<string, number>();
      layerMap.forEach((tier, targetIdx) => {
        if (targetIdx !== idx) byId.set(voronoiAllPts![targetIdx].id, tier);
      });
      siteTierCache.set(siteId, byId);
      return byId;
    };

    const hasPerSectorBeamwidth =
      mutual &&
      (sourceSites.some((s) => s.beamwidth !== undefined && isFinite(s.beamwidth) && s.beamwidth > 0) ||
        candidateTargets.some((s) => s.beamwidth !== undefined && isFinite(s.beamwidth) && s.beamwidth > 0));
    const useJsOnly =
      hasPerSectorBeamwidth ||
      angleTolerance > 0 ||
      tierLimit !== null ||
      (minDistance !== null && isFinite(minDistance));

    // The Go/WASM engine keeps the dataset in its own memory and returns the
    // neighbour lists for a range of sources. It is optional: if it is not
    // available (or advanced JS-only RF rules are active) the JavaScript path
    // below runs with full feature support.
    const targetIds = candidateTargets.map((s) => s.id);
    const targetCoords = toTargetCoords(candidateTargets);
    const candidateTargetsByKey = new Map<string, Site>();
    if (mutual) {
      for (let t = 0; t < candidateTargets.length; t++) {
        const ct = candidateTargets[t];
        candidateTargetsByKey.set(ct.sectorKey ?? `tgt-${t}`, ct);
      }
    }
    const engineReady = siteTiersPrecomputed.then(() =>
      useJsOnly
        ? false
        : engineSetup({
            sourceIds: sourceSites.map((s) => s.id),
            sourceLat: sourceSites.map((s) => s.lat),
            sourceLon: sourceSites.map((s) => s.lng),
            sourceAzimuth: sourceSites.map((s) => s.azimuth ?? NaN),
            targetAzimuth: mutual && engineHasTarget ? candidateTargets.map(s => s.azimuth ?? NaN) : undefined,
            sourceBeamwidth: mutual ? undefined : sourceSites.map((s) => s.beamwidth ?? NaN),
            targetIds: engineHasTarget ? targetIds : undefined,
            targetLat: engineHasTarget ? candidateTargets.map((s) => s.lat) : undefined,
            targetLon: engineHasTarget ? candidateTargets.map((s) => s.lng) : undefined,
            hasTarget: engineHasTarget,
            nNeighbors,
            voronoiLayers,
            beamWidth,
            unit,
            method,
            excludeZero: mutual || excludeZero,
            maxDistance,
            distanceOp,
          }).then(
            (ok) => {
              if (ok && onProgress) onProgress(2);
              return ok;
            },
            () => false,
          ),
    );

    const processedSites: SiteWithNeighbors[] = [];
    const total = sourceSites.length;
    let currentIndex = 0;
    const CHUNK_SIZE = 50;
    let engineTried = false;

    // Runs the whole source list through the engine in ranges, then reuses the
    // existing finalize() so the connections, isNeighbor flags and unified site
    // list are built exactly as before.
    const ENGINE_CHUNK = 1000;
    const engineStep = async (from: number) => {
      const uniIds = method === "voronoi" && voronoiAllPts ? voronoiAllPts.map((s) => s.id) : null;
      // Brute force returns indices into the target list, Voronoi indices into
      // the unified list - the engine keeps the same convention.
      const idOf = (i: number) => (uniIds ? uniIds[i] : targetIds[i]);
      const collected: { site: Site; neighbors: NeighborResult[] }[] = [];
      for (let start = from; start < total; start += ENGINE_CHUNK) {
        const end = Math.min(start + ENGINE_CHUNK, total);
        const range = await engineCalcRange(idOf, start, end);
        if (!range) {
          engineFallback();
          return;
        }
        for (let i = 0; i < end - start; i++) {
          const srcSite = sourceSites[start + i];
          const tierMap = mutual && range.rows[i].length > 0 ? getSiteTierMap(srcSite.id) : undefined;
          collected.push({
            site: srcSite.sectorKey ? srcSite : { ...srcSite, sectorKey: `src-${start + i}` },
            neighbors: range.rows[i].map((r) => {
              if (mutual) {
                const target = candidateTargets[r.index];
                return enrichNeighborResult(
                  srcSite,
                  target,
                  sectorResult(target, r.index, r.dist),
                  multiplier,
                  tierMap,
                );
              }
              return method === "voronoi"
                ? { to: r.to, dist: r.dist, layer: r.layer }
                : { to: r.to, dist: r.dist };
            }),
          });
        }
        currentIndex = end;
        if (onProgress) onProgress(Math.round((end / total) * 90));
      }
      for (const c of collected) {
        processedSites.push({ ...c.site, neighbors: c.neighbors });
      }
      finalize();
    };

    const engineFallback = () => {
      // The engine failed part way: drop whatever it produced and redo the
      // whole list in JavaScript.
      processedSites.length = 0;
      currentIndex = 0;
      if (onProgress) onProgress(0);
      processChunk();
    };

    const processChunk = () => {
      const end = Math.min(currentIndex + CHUNK_SIZE, total);

      if (!engineTried) {
        engineTried = true;
        engineReady.then((ok) => {
          // The engine owns the dataset only once setup succeeded; without it
          // the JavaScript path has to run from the start, otherwise the
          // promise never settles and the progress bar spins forever.
          if (ok) engineStep(0);
          else processChunk();
        });
        return;
      }

      for (let i = currentIndex; i < end; i++) {
        const s1 = sourceSites[i];
        let neighbors: NeighborResult[] = [];

        if (method === "voronoi" && voronoiAllPts) {
          const srcIdx = engineIndexOf.get(s1.id);
          if (srcIdx !== undefined) {
            ensureTriangulation();
            let layerMap = getDelaunayNeighborsNLayers(
              voronoiTriangles!,
              srcIdx,
              voronoiLayers,
              voronoiAdjacency!,
            );

            // Handle degenerate duplicate coordinates fallback
            if (layerMap.size === 0) {
              let fallbackIdx = -1;
              let minDist = Infinity;
              voronoiAllPts.forEach((s, idx) => {
                if (idx !== srcIdx) {
                  const d = haversine(s1.lat, s1.lng, s.lat, s.lng);
                  if (d < minDist) {
                    minDist = d;
                    fallbackIdx = idx;
                  }
                }
              });
              if (fallbackIdx >= 0) {
                layerMap = getDelaunayNeighborsNLayers(
                  voronoiTriangles!,
                  fallbackIdx,
                  voronoiLayers,
                  voronoiAdjacency!,
                );
              }
            }

            const results: NeighborResult[] = [];
            layerMap.forEach((layer, idx) => {
              if (idx !== srcIdx) {
                const d =
                  haversine(
                    s1.lat,
                    s1.lng,
                    voronoiAllPts![idx].lat,
                    voronoiAllPts![idx].lng,
                  ) * multiplier;
                results.push({ to: voronoiAllPts![idx].id, dist: d, layer });
              }
            });
            results.sort((a, b) => a.dist - b.dist);
            neighbors = results;
          }
        } else {
          // Brute force N-NN. Targets are held in flat typed arrays and the top
          // nNeighbors are tracked in a sorted window, so each source costs one
          // pass over the targets instead of building and sorting a full array
          // of every distance. Equal distances keep the earlier target, which
          // is what a stable sort of the full list used to do.
          const tierMap = tierLimit !== null ? getSiteTierMap(s1.id) : undefined;
          const rawNeighbors = bruteForceNeighbors(
            s1,
            engineHasTarget,
            mutual || excludeZero,
            maxDistance,
            distanceOp,
            multiplier,
            nNeighbors,
            targetCoords,
            targetIds,
            beamWidth,
            mutual ? candidateTargets : undefined,
            {
              angleTolerance,
              allowedTargetSiteIds: tierLimit !== null ? tierMap : undefined,
              minDistance,
            },
          );
          if (mutual) {
            const resolvedTierMap = tierMap ?? (rawNeighbors.length > 0 ? getSiteTierMap(s1.id) : undefined);
            neighbors = rawNeighbors.map((nr) => {
              const target = (nr.toKey ? candidateTargetsByKey.get(nr.toKey) : undefined) ?? allSitesMap.get(nr.to);
              return target ? enrichNeighborResult(s1, target, nr, multiplier, resolvedTierMap) : nr;
            });
          } else {
            neighbors = rawNeighbors;
          }
        }

        const srcWithKey = s1.sectorKey ? s1 : { ...s1, sectorKey: `src-${i}` };
        processedSites.push({ ...srcWithKey, neighbors });
      }

      currentIndex = end;
      const progress = Math.round((currentIndex / total) * 90);
      if (onProgress) onProgress(progress);

      if (currentIndex < total) {
        setTimeout(processChunk, 0);
      } else {
        finalize();
      }
    };

    const finalize = () => finalizeSites(processedSites);

    setTimeout(processChunk, 0);
  });
}
