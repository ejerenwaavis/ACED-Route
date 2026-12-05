import { AcedRouting } from 'aced-routing';
import { Network } from '@capacitor/network';
import { getLanguage } from '../utils/i18n';
import { decodePolyline6, computeStopSignature } from '../utils/geoUtils';
import { api } from './api';
import { diagnosticLogger } from './diagnosticLogger';

const VALHALLA_DIRECT_URL = 'https://valhalla1.openstreetmap.de/route';
const OSRM_DIRECT_BASE = 'https://router.project-osrm.org/route/v1/driving';

const ACTIVE_REGION_KEY = 'aced_active_region';
const DB_NAME = 'aced_routing_db';
const DB_VERSION = 2;
const STORE_NAME = 'geometry_cache';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function openRouteDB() {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('system_logs')) {
          db.createObjectStore('system_logs', { keyPath: 'id', autoIncrement: true });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function getCachedGeometry(key) {
  try {
    const db = await openRouteDB();
    if (!db) return null;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result ? req.result.data : null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function setCachedGeometry(key, data) {
  try {
    const db = await openRouteDB();
    if (!db) return;
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.put({ id: key, data, updatedAt: Date.now() });
  } catch (_) {}
}

export function toLngLatPair(pt) {
  if (!pt || pt.length < 2) return null;
  let a = Number(pt[0]), b = Number(pt[1]);
  if (isNaN(a) || isNaN(b)) return null;
  // If a is latitude (positive 20..70 in US) and b is longitude (negative -130..-60 in US)
  if (a > 0 && b < 0) return [b, a];
  return [a, b]; // Standard [lng, lat]
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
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

/**
 * Collapses consecutive duplicate stop coordinates (e.g. multiple packages at the same apartment/suite)
 * so Valhalla/OSRM never receive zero-length legs or waste chunk slots.
 */
function dedupeConsecutiveCoords(coords) {
  if (!Array.isArray(coords) || coords.length === 0) return [];
  const out = [[Number(coords[0][0]), Number(coords[0][1])]];
  for (let i = 1; i < coords.length; i++) {
    const lng = Number(coords[i][0]);
    const lat = Number(coords[i][1]);
    const prev = out[out.length - 1];
    if (Math.abs(lng - prev[0]) > 1e-5 || Math.abs(lat - prev[1]) > 1e-5) {
      out.push([lng, lat]);
    }
  }
  return out;
}

const VALHALLA_MAX_CHUNK_LOCATIONS = 10;
const VALHALLA_CHUNK_PAUSE_MS = 350;
const OSRM_MAX_COORDS_PER_REQ = 80;

async function postValhallaWithRetry(locations, { maxRetries = 2, timeoutMs = 8000 } = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(VALHALLA_DIRECT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          locations,
          costing: 'auto',
          directions_options: { units: 'kilometers', language: 'en-US' }
        }),
        signal: controller.signal
      });
      clearTimeout(timeout);
      if (res.ok) {
        return await res.json();
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt === maxRetries) return null;
      const retryAfterSec = Number(res.headers.get('retry-after'));
      const backoffMs = !Number.isNaN(retryAfterSec) && retryAfterSec > 0
        ? Math.min(retryAfterSec * 1000, 4000)
        : 700 * Math.pow(2, attempt);
      await sleep(backoffMs);
    } catch {
      clearTimeout(timeout);
      if (attempt === maxRetries) return null;
      await sleep(700 * Math.pow(2, attempt));
    }
  }
  return null;
}

function formatOsrmInstruction(step) {
  const man = step?.maneuver || {};
  const type = man.type || 'continue';
  const mod = man.modifier ? man.modifier.replace(/_/g, ' ') : '';
  const street = step?.name ? ` onto ${step.name}` : '';

  if (type === 'depart') return `Head ${mod || 'forward'}${street}`.trim();
  if (type === 'arrive') return 'Arrive at destination';
  if (type === 'turn') return `Turn ${mod || 'ahead'}${street}`.trim();
  if (type === 'roundabout' || type === 'rotary') return `Enter roundabout${street}`.trim();
  if (type === 'merge') return `Merge ${mod}${street}`.replace(/\s+/g, ' ').trim();
  if (type === 'on ramp' || type === 'off ramp') return `Take ramp ${mod}${street}`.replace(/\s+/g, ' ').trim();
  if (type === 'fork') return `Keep ${mod || 'ahead'} at fork${street}`.trim();
  if (type === 'new name' || type === 'continue') return `Continue${street}`.trim();
  return `${type.charAt(0).toUpperCase() + type.slice(1)} ${mod}${street}`.replace(/\s+/g, ' ').trim();
}

function mapOsrmManeuverType(step) {
  const type = step?.maneuver?.type || '';
  const mod = step?.maneuver?.modifier || '';
  if (type === 'arrive') return 4;
  if (mod.includes('sharp left')) return 14;
  if (mod.includes('slight left')) return 16;
  if (mod.includes('left')) return 15;
  if (mod.includes('sharp right')) return 11;
  if (mod.includes('slight right')) return 9;
  if (mod.includes('right')) return 10;
  if (mod.includes('uturn')) return 12;
  return 1;
}

async function fetchOsrmSingleBatch(coords, { includeSteps = false, maxRetries = 1, timeoutMs = 10000 } = {}) {
  const coordStr = coords.map((pt) => `${Number(pt[0]).toFixed(6)},${Number(pt[1]).toFixed(6)}`).join(';');
  const url = `${OSRM_DIRECT_BASE}/${coordStr}?overview=full&geometries=geojson&steps=${includeSteps ? 'true' : 'false'}`;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeout);
      if (res.ok) {
        const data = await res.json();
        const route = data?.routes?.[0];
        if (data?.code === 'Ok' && route?.geometry?.coordinates?.length >= 2) {
          const instructions = [];
          if (includeSteps && Array.isArray(route.legs)) {
            for (const leg of route.legs) {
              for (const step of leg.steps || []) {
                instructions.push({
                  instruction: formatOsrmInstruction(step),
                  streetNames: step.name ? [step.name] : [],
                  distanceMeters: Math.round(step.distance || 0),
                  timeSeconds: Math.round(step.duration || 0),
                  type: mapOsrmManeuverType(step)
                });
              }
            }
          }
          return {
            coordinates: route.geometry.coordinates,
            distanceMeters: Math.round(route.distance || 0),
            durationSeconds: Math.round(route.duration || 0),
            instructions
          };
        }
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt === maxRetries) return null;
      await sleep(700 * Math.pow(2, attempt));
    } catch {
      clearTimeout(timeout);
      if (attempt === maxRetries) return null;
      await sleep(700 * Math.pow(2, attempt));
    }
  }
  return null;
}

export async function fetchOsrmDirectRoute(coords, { includeSteps = false } = {}) {
  if (!Array.isArray(coords) || coords.length < 2) return null;
  if (coords.length <= OSRM_MAX_COORDS_PER_REQ) {
    return fetchOsrmSingleBatch(coords, { includeSteps });
  }

  const combinedCoords = [];
  let totalDist = 0;
  let totalTime = 0;
  const combinedInstructions = [];

  for (let i = 0; i < coords.length - 1; i += (OSRM_MAX_COORDS_PER_REQ - 1)) {
    if (i > 0) await sleep(300);
    const slice = coords.slice(i, Math.min(coords.length, i + OSRM_MAX_COORDS_PER_REQ));
    if (slice.length < 2) continue;
    const part = await fetchOsrmSingleBatch(slice, { includeSteps });
    if (!part || !part.coordinates?.length) return null;

    totalDist += part.distanceMeters;
    totalTime += part.durationSeconds;
    if (includeSteps && part.instructions?.length) {
      combinedInstructions.push(...part.instructions);
    }
    for (let j = 0; j < part.coordinates.length; j++) {
      if (i > 0 && j === 0) continue;
      combinedCoords.push(part.coordinates[j]);
    }
  }

  return combinedCoords.length >= 2
    ? {
        coordinates: combinedCoords,
        distanceMeters: totalDist,
        durationSeconds: totalTime,
        instructions: combinedInstructions
      }
    : null;
}

/**
 * Solves multi-waypoint stop sequence via paced direct Valhalla API + OSRM fallback.
 * Respects public OSM Valhalla demo server limit (max 10 locations per request)
 * using a sequential paced queue (350ms pause, 2 retries w/ backoff) + per-chunk & full OSRM rescue.
 */
export async function fetchValhallaDirectRoute(coords) {
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const deduped = dedupeConsecutiveCoords(coords);
  if (deduped.length < 2) {
    return {
      coordinates: [coords[0], coords[coords.length - 1]],
      distanceMeters: 0,
      durationSeconds: 0,
      provider: 'trivial'
    };
  }

  if (deduped.length <= VALHALLA_MAX_CHUNK_LOCATIONS) {
    const locations = deduped.map((pt) => ({ lon: Number(pt[0]), lat: Number(pt[1]), type: 'break' }));
    const data = await postValhallaWithRetry(locations, { maxRetries: 2, timeoutMs: 8000 });
    if (data?.trip?.legs?.length) {
      const allCoords = [];
      for (let i = 0; i < data.trip.legs.length; i++) {
        const legCoords = decodePolyline6(data.trip.legs[i].shape);
        for (let j = 0; j < legCoords.length; j++) {
          if (i > 0 && j === 0) continue;
          allCoords.push(legCoords[j]);
        }
      }
      if (allCoords.length >= 2) {
        return {
          coordinates: allCoords,
          distanceMeters: Math.round((data.trip.summary?.length || 0) * 1000),
          durationSeconds: Math.round(data.trip.summary?.time || 0),
          provider: 'valhalla'
        };
      }
    }

    const osrmSingle = await fetchOsrmDirectRoute(deduped, { includeSteps: false });
    if (osrmSingle?.coordinates?.length >= 2) {
      return { ...osrmSingle, provider: 'osrm' };
    }
    return null;
  }

  // Paced sequential chunking for > 10 locations (never unthrottled Promise.all)
  const chunks = [];
  for (let i = 0; i < deduped.length - 1; i += (VALHALLA_MAX_CHUNK_LOCATIONS - 1)) {
    const slice = deduped.slice(i, Math.min(deduped.length, i + VALHALLA_MAX_CHUNK_LOCATIONS));
    if (slice.length >= 2) chunks.push(slice);
  }

  const combinedCoords = [];
  let totalDist = 0;
  let totalTime = 0;
  let usedOsrmRescue = false;
  let usedRawFallback = false;

  for (let c = 0; c < chunks.length; c++) {
    if (c > 0) {
      await sleep(VALHALLA_CHUNK_PAUSE_MS);
    }
    const slice = chunks[c];
    const locations = slice.map((pt) => ({ lon: Number(pt[0]), lat: Number(pt[1]), type: 'break' }));
    const data = await postValhallaWithRetry(locations, { maxRetries: 2, timeoutMs: 8000 });

    let chunkCoords = null;
    let chunkDist = 0;
    let chunkDur = 0;

    if (data?.trip?.legs?.length) {
      const pts = [];
      for (let i = 0; i < data.trip.legs.length; i++) {
        const legCoords = decodePolyline6(data.trip.legs[i].shape);
        for (let j = 0; j < legCoords.length; j++) {
          if (i > 0 && j === 0) continue;
          pts.push(legCoords[j]);
        }
      }
      if (pts.length >= 2) {
        chunkCoords = pts;
        chunkDist = Math.round((data.trip.summary?.length || 0) * 1000);
        chunkDur = Math.round(data.trip.summary?.time || 0);
      }
    }

    if (!chunkCoords) {
      // Per-chunk OSRM rescue so one rate-limited Valhalla chunk never discards the whole sequence
      const osrmChunk = await fetchOsrmDirectRoute(slice, { includeSteps: false });
      if (osrmChunk?.coordinates?.length >= 2) {
        chunkCoords = osrmChunk.coordinates;
        chunkDist = osrmChunk.distanceMeters;
        chunkDur = osrmChunk.durationSeconds;
        usedOsrmRescue = true;
      }
    }

    // Guaranteed per-chunk fallback: if both Valhalla & OSRM fail/timeout for this slice,
    // fall back to raw [lng, lat] coordinates for that segment so lines are never empty.
    if (!chunkCoords || chunkCoords.length < 2) {
      chunkCoords = slice.map((pt) => [Number(pt[0]), Number(pt[1])]);
      usedRawFallback = true;
    }

    totalDist += chunkDist;
    totalTime += chunkDur;
    for (let j = 0; j < chunkCoords.length; j++) {
      if (c > 0 && j === 0) continue;
      combinedCoords.push(chunkCoords[j]);
    }
  }

  if (combinedCoords.length >= 2) {
    return {
      coordinates: combinedCoords,
      distanceMeters: totalDist,
      durationSeconds: totalTime,
      provider: usedRawFallback
        ? 'valhalla+raw-fallback'
        : (usedOsrmRescue ? 'valhalla+osrm-hybrid' : 'valhalla-paced')
    };
  }

  // Full-sequence OSRM fallback (solves 50+ stops in one request)
  const osrmFull = await fetchOsrmDirectRoute(deduped, { includeSteps: false });
  if (osrmFull?.coordinates?.length >= 2) {
    return { ...osrmFull, provider: 'osrm' };
  }

  return null;
}

/**
 * High-level offline routing, TTS voice guidance, and regional basemap management service.
 */
export const routingService = {
  /**
   * Returns whether current device connection is Wi-Fi via native Android/iOS Network plugin.
   * Accurately prevents false cellular warnings.
   */
  async isWifiConnection() {
    try {
      const status = await Network.getStatus();
      if (status && status.connectionType) {
        return status.connectionType === 'wifi';
      }
    } catch {
      // Fallback
    }

    if (typeof navigator !== 'undefined' && 'connection' in navigator) {
      const conn = navigator.connection;
      if (conn && conn.type) {
        return conn.type === 'wifi';
      }
    }
    return true;
  },

  /**
   * Checks local storage/native disk for installed Valhalla routing tiles and PMTiles basemap.
   */
  async checkRegion(regionId) {
    try {
      return await AcedRouting.checkRegionAvailable({ region: regionId });
    } catch (err) {
      console.warn(`[routingService] checkRegion failed for ${regionId}:`, err);
      return { available: false, sizeMB: 0 };
    }
  },

  /**
   * Downloads and installs a region's Valhalla tiles bundle (.zip) AND .pmtiles visual basemap.
   */
  async downloadRegion(region) {
    const regionId = region.id || region.regionName;
    const bundleUrl = region.routing?.bundleUrl || region.bundleUrl;
    const pmtilesUrl = region.basemap?.pmtilesUrl || region.pmtilesUrl;

    const res = await AcedRouting.downloadRegionData({
      bundleUrl,
      pmtilesUrl,
      regionName: regionId
    });

    if (res.success) {
      localStorage.setItem(ACTIVE_REGION_KEY, regionId);
    }
    return res;
  },

  /**
   * Deletes a local region's tiles and basemap.
   */
  async deleteRegion(regionId) {
    const res = await AcedRouting.deleteRegionData({ regionName: regionId });
    if (localStorage.getItem(ACTIVE_REGION_KEY) === regionId) {
      localStorage.removeItem(ACTIVE_REGION_KEY);
    }
    return res;
  },

  /**
   * Calculates active route leg (driver vehicle to target stop).
   * 1. Calls server routing proxy (/api/route/active).
   * 1b. Always runs direct Valhalla (w/ retry) -> OSRM fallback whenever Step 1 did not yield valid geometry.
   * 2. On broad failure, checks IndexedDB geometry cache.
   * 3. On cache miss under failure, returns [start, end] with isRoadSnapped: false.
   */
  async calculateRoute(start, end) {
    const startLL = toLngLatPair(start);
    const endLL = toLngLatPair(end);
    if (!startLL || !endLL) {
      return { coordinates: [], isRoadSnapped: false };
    }

    const cacheKey = `act_${startLL[0].toFixed(4)},${startLL[1].toFixed(4)}_${endLL[0].toFixed(4)},${endLL[1].toFixed(4)}`;
    const startTime = Date.now();

    // 1. Attempt Valhalla/OSRM server call
    try {
      const res = await api.calculateActiveRoute(startLL, endLL);
      const durationMs = Date.now() - startTime;
      if (res && Array.isArray(res.coordinates) && res.coordinates.length >= 2) {
        const payload = {
          coordinates: res.coordinates,
          distanceMeters: res.distanceMeters,
          durationSeconds: res.durationSeconds,
          instructions: res.instructions || [],
          isRoadSnapped: true
        };
        await setCachedGeometry(cacheKey, payload);
        diagnosticLogger.logRoutingEvent({
          endpoint: '/api/route/active',
          status: 200,
          level: 'success',
          summary: `✅ /api/route/active succeeded: HTTP 200 (${res.coordinates.length} coords, ${res.distanceMeters || 0}m) in ${durationMs}ms`,
          isRoadSnapped: true,
          cacheHit: false,
          durationMs,
          details: { coordsCount: res.coordinates.length, start: startLL, end: endLL }
        });
        return payload;
      }
    } catch (err) {
      const durationMs = Date.now() - startTime;
      const status = err.status || (err.message && err.message.includes('Failed to fetch') ? 'offline' : 'ERR');
      diagnosticLogger.logRoutingEvent({
        endpoint: '/api/route/active',
        status,
        level: 'warn',
        summary: `❌ /api/route/active failed: HTTP ${status} (${err.message || 'unknown'}) → attempting direct Valhalla/OSRM`,
        isRoadSnapped: false,
        cacheHit: false,
        durationMs,
        details: { error: err.message, status, start: startLL, end: endLL }
      });
    }

    // 1b. Direct Valhalla (w/ retry) -> OSRM fallback (runs whenever Step 1 threw OR returned empty coords)
    try {
      const vData = await postValhallaWithRetry(
        [
          { lon: Number(startLL[0]), lat: Number(startLL[1]), type: 'break' },
          { lon: Number(endLL[0]), lat: Number(endLL[1]), type: 'break' }
        ],
        { maxRetries: 2, timeoutMs: 7500 }
      );
      if (vData?.trip?.legs?.[0]) {
        const leg = vData.trip.legs[0];
        const coordinates = decodePolyline6(leg.shape);
        if (coordinates.length >= 2) {
          const distMeters = Math.round((vData.trip.summary?.length || 0) * 1000);
          const durSeconds = Math.round(vData.trip.summary?.time || 0);
          const instructions = (leg.maneuvers || []).map((m) => ({
            instruction: m.instruction || 'Continue',
            streetNames: m.street_names || [],
            distanceMeters: Math.round((m.length || 0) * 1000),
            timeSeconds: Math.round(m.time || 0),
            type: m.type || 1
          }));
          const payload = {
            coordinates,
            distanceMeters: distMeters,
            durationSeconds: durSeconds,
            instructions,
            isRoadSnapped: true
          };
          await setCachedGeometry(cacheKey, payload);
          diagnosticLogger.logRoutingEvent({
            endpoint: '/active (Valhalla Direct)',
            status: 200,
            level: 'success',
            summary: `✅ Valhalla Direct /active: 200 (${coordinates.length} coords, ${distMeters}m) in ${Date.now() - startTime}ms`,
            isRoadSnapped: true,
            cacheHit: false,
            durationMs: Date.now() - startTime
          });
          return payload;
        }
      }

      const osrmRes = await fetchOsrmDirectRoute([startLL, endLL], { includeSteps: true });
      if (osrmRes?.coordinates?.length >= 2) {
        const payload = {
          coordinates: osrmRes.coordinates,
          distanceMeters: osrmRes.distanceMeters,
          durationSeconds: osrmRes.durationSeconds,
          instructions: osrmRes.instructions || [],
          isRoadSnapped: true
        };
        await setCachedGeometry(cacheKey, payload);
        diagnosticLogger.logRoutingEvent({
          endpoint: '/active (OSRM Direct)',
          status: 200,
          level: 'success',
          summary: `✅ OSRM Direct /active: 200 (${osrmRes.coordinates.length} coords, ${osrmRes.distanceMeters}m) in ${Date.now() - startTime}ms`,
          isRoadSnapped: true,
          cacheHit: false,
          durationMs: Date.now() - startTime
        });
        return payload;
      }
    } catch (_) {}

    // 2. Broad failure handling: Check IndexedDB cache
    const cached = await getCachedGeometry(cacheKey);
    if (cached && cached.coordinates && cached.coordinates.length >= 2) {
      diagnosticLogger.logRoutingEvent({
        endpoint: '/api/route/active',
        status: 'CACHE',
        level: 'info',
        summary: `💾 /api/route/active cache hit: IndexedDB (${cached.coordinates.length} coords) → road-snapped line`,
        isRoadSnapped: true,
        cacheHit: true,
        details: { coordsCount: cached.coordinates.length, cacheKey }
      });
      return { ...cached, isRoadSnapped: true };
    }

    // 3. Cache miss under failure: Return raw endpoints with isRoadSnapped: false
    const distMeters = haversineMeters(startLL[1], startLL[0], endLL[1], endLL[0]);
    diagnosticLogger.logRoutingEvent({
      endpoint: '/api/route/active',
      status: 'FALLBACK',
      level: 'warn',
      summary: `⚠️ /api/route/active fallback: Cache miss → dot trail (${Math.round(distMeters)}m approximate)`,
      isRoadSnapped: false,
      cacheHit: false,
      details: { start: startLL, end: endLL, distanceMeters: Math.round(distMeters) }
    });
    return {
      coordinates: [startLL, endLL],
      distanceMeters: Math.round(distMeters),
      durationSeconds: Math.round(distMeters / 11.1),
      instructions: [
        {
          instruction: 'Head toward destination (Approximate Direction Only)',
          streetNames: [],
          distanceMeters: Math.round(distMeters),
          timeSeconds: Math.round(distMeters / 11.1),
          type: 1
        }
      ],
      isRoadSnapped: false
    };
  },

  /**
   * Solves full manifest stop sequence in a continuous road-snapped path.
   * 1. Calls server proxy (/api/route/sequence) with optional manifestId for MongoDB persistence.
   * 1b. Always runs paced Valhalla Direct -> OSRM Direct fallback whenever Step 1 did not yield valid geometry.
   * 2. On failure, checks IndexedDB cache (keyed by full 5-decimal stopSignature).
   * 3. On cache miss, returns raw stops with isRoadSnapped: false.
   */
  async calculateSequenceRoute(stops, manifestId = null) {
    if (!Array.isArray(stops) || stops.length < 2) {
      return { coordinates: [], isRoadSnapped: false };
    }
    const validCoords = stops.map(toLngLatPair).filter(Boolean);
    if (validCoords.length < 2) {
      return { coordinates: [], isRoadSnapped: false };
    }

    const stopSignature = computeStopSignature(validCoords);
    const cacheKey = `seq_${stopSignature}`;
    const startTime = Date.now();

    // 1. Attempt server multi-waypoint sequence solve (checks/persists MongoDB Manifest.routeGeometry)
    try {
      const res = await api.calculateSequenceRoute(validCoords, manifestId);
      const durationMs = Date.now() - startTime;
      if (res && Array.isArray(res.coordinates) && res.coordinates.length >= 2) {
        const payload = {
          coordinates: res.coordinates,
          distanceMeters: res.distanceMeters,
          durationSeconds: res.durationSeconds,
          isRoadSnapped: true,
          cached: Boolean(res.cached)
        };
        await setCachedGeometry(cacheKey, payload);
        diagnosticLogger.logRoutingEvent({
          endpoint: '/api/route/sequence',
          status: 200,
          level: 'success',
          summary: `✅ /api/route/sequence succeeded${res.cached ? ' [MongoDB cache]' : ''}: HTTP 200 (${res.coordinates.length} coords, ${validCoords.length} stops) in ${durationMs}ms`,
          isRoadSnapped: true,
          cacheHit: Boolean(res.cached),
          durationMs,
          details: { coordsCount: res.coordinates.length, stopCount: validCoords.length, cached: Boolean(res.cached) }
        });
        return payload;
      }
    } catch (err) {
      const durationMs = Date.now() - startTime;
      const status = err.status || (err.message && err.message.includes('Failed to fetch') ? 'offline' : 'ERR');
      diagnosticLogger.logRoutingEvent({
        endpoint: '/api/route/sequence',
        status,
        level: 'warn',
        summary: `❌ /api/route/sequence failed: HTTP ${status} (${err.message || 'unknown'}) → attempting paced Valhalla/OSRM direct`,
        isRoadSnapped: false,
        cacheHit: false,
        durationMs,
        details: { error: err.message, status, stopCount: validCoords.length }
      });
    }

    // 1b. Paced Direct Valhalla -> OSRM fallback (runs whenever Step 1 threw OR returned empty coords)
    try {
      const directResult = await fetchValhallaDirectRoute(validCoords);
      if (directResult && Array.isArray(directResult.coordinates) && directResult.coordinates.length >= 2) {
        const payload = {
          coordinates: directResult.coordinates,
          distanceMeters: directResult.distanceMeters,
          durationSeconds: directResult.durationSeconds,
          isRoadSnapped: true
        };
        await setCachedGeometry(cacheKey, payload);
        diagnosticLogger.logRoutingEvent({
          endpoint: `/sequence (${directResult.provider || 'Direct'})`,
          status: 200,
          level: 'success',
          summary: `✅ Direct /sequence [${directResult.provider || 'valhalla'}]: 200 (${directResult.coordinates.length} coords, ${validCoords.length} stops) in ${Date.now() - startTime}ms`,
          isRoadSnapped: true,
          cacheHit: false,
          durationMs: Date.now() - startTime
        });
        return payload;
      }
    } catch (_) {}

    // 2. Check IndexedDB cache
    const cached = await getCachedGeometry(cacheKey);
    if (cached && cached.coordinates && cached.coordinates.length >= 2) {
      diagnosticLogger.logRoutingEvent({
        endpoint: '/api/route/sequence',
        status: 'CACHE',
        level: 'info',
        summary: `💾 /api/route/sequence cache hit: IndexedDB (${cached.coordinates.length} coords) → road-snapped line`,
        isRoadSnapped: true,
        cacheHit: true,
        details: { coordsCount: cached.coordinates.length, cacheKey }
      });
      return { ...cached, isRoadSnapped: true };
    }

    // 3. Cache miss: Return raw stops with isRoadSnapped: false
    diagnosticLogger.logRoutingEvent({
      endpoint: '/api/route/sequence',
      status: 'FALLBACK',
      level: 'warn',
      summary: `⚠️ /api/route/sequence fallback: Cache miss → sequence dots (${validCoords.length} stops approximate)`,
      isRoadSnapped: false,
      cacheHit: false,
      details: { stopCount: validCoords.length }
    });
    return {
      coordinates: validCoords,
      isRoadSnapped: false
    };
  },

  /**
   * Starts persistent Android Foreground Service (with notification) & iOS background location.
   */
  async startNavigationTracking(options = {}) {
    try {
      if (typeof AcedRouting.startNavigationTracking === 'function') {
        return await AcedRouting.startNavigationTracking({
          title: options.title || 'ACED Route Navigation Active',
          text: options.text || 'Guiding to next stop'
        });
      }
    } catch (err) {
      console.warn('[routingService] startNavigationTracking notice:', err);
    }
    return { success: false };
  },

  /**
   * Stops persistent foreground tracking and dismisses navigation notification.
   */
  async stopNavigationTracking() {
    try {
      if (typeof AcedRouting.stopNavigationTracking === 'function') {
        return await AcedRouting.stopNavigationTracking();
      }
    } catch (err) {
      console.warn('[routingService] stopNavigationTracking notice:', err);
    }
    return { success: false };
  },

  /**
   * Speaks navigation instruction using native neural TTS (Android TextToSpeech / iOS AVSpeechSynthesizer)
   */
  async speak(text, options = {}) {
    if (!text || !text.trim()) return;
    const lang = options.lang || getLanguage();
    try {
      if (typeof AcedRouting.speak === 'function') {
        return await AcedRouting.speak({
          text,
          language: lang,
          lang,
          stopPrevious: options.stopPrevious !== false
        });
      }
    } catch (err) {
      console.warn('[routingService] native speak fallback to Web Speech:', err);
    }

    // Web Speech API fallback
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = lang === 'es' ? 'es-US' : 'en-US';
      window.speechSynthesis.speak(utterance);
    }
  },

  /**
   * Stops any currently speaking voice prompt.
   */
  async stopSpeech() {
    try {
      if (typeof AcedRouting.stopSpeech === 'function') {
        return await AcedRouting.stopSpeech();
      }
    } catch {
      // Ignore
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  },

  /**
   * Subscribes to location updates from the foreground tracking service.
   */
  addLocationListener(callback) {
    if (typeof AcedRouting.addListener === 'function') {
      return AcedRouting.addListener('locationUpdate', callback);
    }
    return { remove: () => {} };
  },

  getActiveRegion() {
    return localStorage.getItem(ACTIVE_REGION_KEY);
  },

  setActiveRegion(regionId) {
    localStorage.setItem(ACTIVE_REGION_KEY, regionId);
  }
};

export default routingService;
