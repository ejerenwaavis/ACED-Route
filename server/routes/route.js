const express = require('express');
const mongoose = require('mongoose');
const Manifest = require('../models/Manifest');
const requireAuth = require('../middleware/requireAuth');

const router = express.Router();
router.use(requireAuth);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function encodeSignedNumber(num) {
  let sgnNum = num < 0 ? ~(num << 1) : (num << 1);
  let encoded = '';
  while (sgnNum >= 0x20) {
    encoded += String.fromCharCode((0x20 | (sgnNum & 0x1f)) + 63);
    sgnNum >>>= 5;
  }
  encoded += String.fromCharCode(sgnNum + 63);
  return encoded;
}

/**
 * Encodes an array of [longitude, latitude] GeoJSON number pairs into a
 * Valhalla-compatible 1e-6 delta-encoded polyline6 string.
 */
function encodePolyline6(coordinates) {
  if (!Array.isArray(coordinates) || coordinates.length === 0) return '';
  const factor = 1e6;
  let prevLat = 0;
  let prevLng = 0;
  let output = '';

  for (let i = 0; i < coordinates.length; i++) {
    const pt = coordinates[i];
    if (!pt || pt.length < 2) continue;
    const lng = Math.round(Number(pt[0]) * factor);
    const lat = Math.round(Number(pt[1]) * factor);
    if (Number.isNaN(lat) || Number.isNaN(lng)) continue;

    output += encodeSignedNumber(lat - prevLat);
    output += encodeSignedNumber(lng - prevLng);
    prevLat = lat;
    prevLng = lng;
  }
  return output;
}

/**
 * Fast bitwise polyline6 decoder for Valhalla's 1e-6 delta-encoded geometry strings.
 * Returns array of [longitude, latitude] GeoJSON number pairs.
 */
function decodePolyline6(str) {
  if (!str) return [];
  let index = 0, lat = 0, lng = 0;
  const coordinates = [];
  const factor = 1e6;
  while (index < str.length) {
    let b, shift = 0, result = 0;
    do {
      b = str.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    const dlat = ((result & 1) ? ~(result >> 1) : (result >> 1));
    lat += dlat;

    shift = 0;
    result = 0;
    do {
      b = str.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    const dlng = ((result & 1) ? ~(result >> 1) : (result >> 1));
    lng += dlng;

    coordinates.push([Number((lng / factor).toFixed(6)), Number((lat / factor).toFixed(6))]);
  }
  return coordinates;
}

/**
 * Deterministic 64-bit hash signature of ordered [lng, lat] stops rounded to 5 decimal places (~1.1m).
 * Identical algorithm on server and client so re-sequencing invalidates stale cached geometry.
 */
function computeStopSignature(stops) {
  if (!Array.isArray(stops) || stops.length < 2) return '';
  const raw = stops
    .map((pt) => `${Number(pt[0]).toFixed(5)},${Number(pt[1]).toFixed(5)}`)
    .join(';');
  let h1 = 0xdeadbeef ^ raw.length;
  let h2 = 0x41c6ce57 ^ raw.length;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `v1_${stops.length}_${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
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

// Strictly attempt local/custom Valhalla ONLY when VALHALLA_URL is explicitly configured
const CONFIGURED_VALHALLA_URL = process.env.VALHALLA_URL
  ? process.env.VALHALLA_URL.trim().replace(/\/+$/, '')
  : null;
const VALHALLA_FALLBACK = 'https://valhalla1.openstreetmap.de';
const OSRM_BASE = 'https://router.project-osrm.org/route/v1/driving';

const VALHALLA_CHUNK_PAUSE_MS = 350;
const OSRM_MAX_COORDS_PER_REQ = 80;

function logServerEvent(type, message, meta = {}) {
  const ts = new Date().toISOString();
  console.log(`[Route API] [${ts}] [${type}] ${message}`, Object.keys(meta).length ? JSON.stringify(meta) : '');
}

/**
 * Executes a single Valhalla POST request with up to `maxRetries` retries and exponential backoff
 * on HTTP 429 (rate-limit), 5xx, or transient network errors.
 */
async function fetchValhallaWithRetry(baseUrl, payload, { maxRetries = 2, timeoutMs = 8000 } = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${baseUrl}/route`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      clearTimeout(timeout);

      if (res.ok) {
        return await res.json();
      }

      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt === maxRetries) {
        return null;
      }

      const retryAfterSec = Number(res.headers.get('retry-after'));
      const backoffMs = !Number.isNaN(retryAfterSec) && retryAfterSec > 0
        ? Math.min(retryAfterSec * 1000, 4000)
        : 700 * Math.pow(2, attempt);
      await sleep(backoffMs);
    } catch (err) {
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
  const url = `${OSRM_BASE}/${coordStr}?overview=full&geometries=geojson&steps=${includeSteps ? 'true' : 'false'}`;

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
    } catch (err) {
      clearTimeout(timeout);
      if (attempt === maxRetries) return null;
      await sleep(700 * Math.pow(2, attempt));
    }
  }
  return null;
}

/**
 * Solves arbitrary 2..N coordinate route via OSRM public router.
 * Handles 50+ stops in a single HTTP call (chunks sequentially only if > 80 unique stops).
 */
async function fetchOsrmRoute(coords, { includeSteps = false } = {}) {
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

function decodeValhallaTripCoords(trip) {
  const allCoords = [];
  for (let i = 0; i < trip.legs.length; i++) {
    const legCoords = decodePolyline6(trip.legs[i].shape);
    for (let j = 0; j < legCoords.length; j++) {
      if (i > 0 && j === 0) continue;
      allCoords.push(legCoords[j]);
    }
  }
  return allCoords;
}

/**
 * Solves multi-stop road-snapped sequence geometry:
 * 1. Explicit VALHALLA_URL (only if configured in env)
 * 2. Paced sequential Valhalla chunks (350ms pause, 2 retries w/ backoff) + per-chunk OSRM rescue
 * 3. Full-sequence OSRM fallback
 */
async function solveSequenceGeometry(rawStops, costing = 'auto') {
  const deduped = dedupeConsecutiveCoords(rawStops);
  if (deduped.length < 2) {
    const pt = rawStops[0] ? [Number(rawStops[0][0]), Number(rawStops[0][1])] : [0, 0];
    return {
      coordinates: [pt, pt],
      distanceMeters: 0,
      durationSeconds: 0,
      provider: 'trivial'
    };
  }

  const payload = {
    locations: deduped.map((pt) => ({ lon: Number(pt[0]), lat: Number(pt[1]), type: 'break' })),
    costing,
    directions_options: { units: 'kilometers', language: 'en-US' }
  };

  // 1. Try explicitly configured VALHALLA_URL only (never waste 4s on dead localhost default)
  if (CONFIGURED_VALHALLA_URL) {
    const customData = await fetchValhallaWithRetry(CONFIGURED_VALHALLA_URL, payload, {
      maxRetries: 1,
      timeoutMs: 5000
    });
    if (customData?.trip?.legs?.length) {
      const coordinates = decodeValhallaTripCoords(customData.trip);
      if (coordinates.length >= 2) {
        return {
          coordinates,
          distanceMeters: Math.round((customData.trip.summary?.length || 0) * 1000),
          durationSeconds: Math.round(customData.trip.summary?.time || 0),
          provider: 'valhalla-custom'
        };
      }
    }
  }

  // 2. Public Valhalla with paced sequential chunking + per-chunk OSRM rescue
  if (CONFIGURED_VALHALLA_URL !== VALHALLA_FALLBACK) {
    if (payload.locations.length > 10) {
      const chunks = [];
      for (let i = 0; i < deduped.length - 1; i += 9) {
        const slice = deduped.slice(i, Math.min(deduped.length, i + 10));
        if (slice.length >= 2) chunks.push(slice);
      }

      const combinedCoords = [];
      let totalDistanceMeters = 0;
      let totalDurationSeconds = 0;
      let usedOsrmRescue = false;
      let usedRawFallback = false;

      for (let c = 0; c < chunks.length; c++) {
        if (c > 0) {
          await sleep(VALHALLA_CHUNK_PAUSE_MS);
        }
        const slice = chunks[c];
        const chunkPayload = {
          ...payload,
          locations: slice.map((pt) => ({ lon: Number(pt[0]), lat: Number(pt[1]), type: 'break' }))
        };

        const vChunk = await fetchValhallaWithRetry(VALHALLA_FALLBACK, chunkPayload, {
          maxRetries: 2,
          timeoutMs: 8000
        });

        let chunkCoords = null;
        let chunkDist = 0;
        let chunkDur = 0;

        if (vChunk?.trip?.legs?.length) {
          const pts = decodeValhallaTripCoords(vChunk.trip);
          if (pts.length >= 2) {
            chunkCoords = pts;
            chunkDist = Math.round((vChunk.trip.summary?.length || 0) * 1000);
            chunkDur = Math.round(vChunk.trip.summary?.time || 0);
          }
        }

        if (!chunkCoords) {
          // Per-chunk OSRM rescue so one failed Valhalla chunk never discards the whole sequence
          const osrmChunk = await fetchOsrmRoute(slice, { includeSteps: false });
          if (osrmChunk?.coordinates?.length >= 2) {
            chunkCoords = osrmChunk.coordinates;
            chunkDist = osrmChunk.distanceMeters;
            chunkDur = osrmChunk.durationSeconds;
            usedOsrmRescue = true;
          }
        }

        // Guaranteed per-chunk fallback: if both Valhalla & OSRM fail/timeout for this slice,
        // preserve the raw [lng, lat] coordinates for this segment so lines are never empty.
        if (!chunkCoords || chunkCoords.length < 2) {
          chunkCoords = slice.map((pt) => [Number(pt[0]), Number(pt[1])]);
          usedRawFallback = true;
        }

        totalDistanceMeters += chunkDist;
        totalDurationSeconds += chunkDur;
        for (let j = 0; j < chunkCoords.length; j++) {
          if (c > 0 && j === 0) continue;
          combinedCoords.push(chunkCoords[j]);
        }
      }

      if (combinedCoords.length >= 2) {
        return {
          coordinates: combinedCoords,
          distanceMeters: totalDistanceMeters,
          durationSeconds: totalDurationSeconds,
          provider: usedRawFallback
            ? 'valhalla+raw-fallback'
            : (usedOsrmRescue ? 'valhalla+osrm-hybrid' : 'valhalla-paced')
        };
      }
    } else {
      const singleValhalla = await fetchValhallaWithRetry(VALHALLA_FALLBACK, payload, {
        maxRetries: 2,
        timeoutMs: 8000
      });
      if (singleValhalla?.trip?.legs?.length) {
        const coordinates = decodeValhallaTripCoords(singleValhalla.trip);
        if (coordinates.length >= 2) {
          return {
            coordinates,
            distanceMeters: Math.round((singleValhalla.trip.summary?.length || 0) * 1000),
            durationSeconds: Math.round(singleValhalla.trip.summary?.time || 0),
            provider: 'valhalla'
          };
        }
      }
    }
  }

  // 3. Full-sequence OSRM fallback (solves 50+ stops in a single call)
  const osrmFull = await fetchOsrmRoute(deduped, { includeSteps: false });
  if (osrmFull?.coordinates?.length >= 2) {
    return {
      coordinates: osrmFull.coordinates,
      distanceMeters: osrmFull.distanceMeters,
      durationSeconds: osrmFull.durationSeconds,
      provider: 'osrm'
    };
  }

  throw new Error('Both Valhalla and OSRM routing services unreachable');
}

/**
 * POST /api/route/sequence
 * Multi-waypoint solve across all manifest stops with optional MongoDB Manifest persistence.
 * Request: { stops: [[lng, lat], ...], costing?: string, manifestId?: string }
 * Response: { coordinates, distanceMeters, durationSeconds, isRoadSnapped: true, cached: boolean }
 */
router.post('/sequence', requireAuth, async (req, res) => {
  const startTs = Date.now();
  try {
    const { stops, costing = 'auto', manifestId = null } = req.body;
    if (!Array.isArray(stops) || stops.length < 2) {
      logServerEvent('WARN', 'POST /sequence invalid payload: fewer than 2 stops');
      return res.status(400).json({ error: 'Must provide an array of at least 2 stop [lng, lat] coordinate pairs' });
    }

    const driverId = req.user?.sub || req.user?.id || req.user?._id;
    const stopSignature = computeStopSignature(stops);
    let manifestDoc = null;

    // 1. Check persisted MongoDB Manifest.routeGeometry if manifestId is valid & scoped to req.user
    if (
      manifestId &&
      driverId &&
      mongoose.Types.ObjectId.isValid(manifestId) &&
      mongoose.connection.readyState === 1
    ) {
      try {
        manifestDoc = await Manifest.findOne({ _id: manifestId, driver: driverId })
          .select('_id routeGeometry')
          .lean();

        if (
          manifestDoc?.routeGeometry?.stopSignature === stopSignature &&
          manifestDoc.routeGeometry.sequencePolyline6
        ) {
          const cachedCoords = decodePolyline6(manifestDoc.routeGeometry.sequencePolyline6);
          if (cachedCoords.length >= 2) {
            const elapsed = Date.now() - startTs;
            logServerEvent('SUCCESS', `POST /sequence MongoDB cache hit (${cachedCoords.length} coords) in ${elapsed}ms`, {
              manifestId,
              stopSignature
            });
            return res.json({
              coordinates: cachedCoords,
              distanceMeters: manifestDoc.routeGeometry.distanceMeters || 0,
              durationSeconds: manifestDoc.routeGeometry.durationSeconds || 0,
              isRoadSnapped: true,
              cached: true
            });
          }
        }
      } catch (dbLookupErr) {
        logServerEvent('WARN', `POST /sequence MongoDB cache check skipped: ${dbLookupErr.message}`);
      }
    }

    logServerEvent('INFO', `POST /sequence processing ${stops.length} stops (costing=${costing})`, {
      user: driverId || req.user?.email || 'authenticated',
      manifestId: manifestId || undefined,
      firstStop: stops[0],
      lastStop: stops[stops.length - 1]
    });

    // 2. Solve road-snapped sequence via paced Valhalla / OSRM
    const solved = await solveSequenceGeometry(stops, costing);

    // 3. Persist solved geometry onto the driver's Manifest document in MongoDB
    if (manifestDoc?._id && mongoose.connection.readyState === 1) {
      try {
        const sequencePolyline6 = encodePolyline6(solved.coordinates);
        await Manifest.updateOne(
          { _id: manifestDoc._id, driver: driverId },
          {
            $set: {
              routeGeometry: {
                sequencePolyline6,
                distanceMeters: solved.distanceMeters,
                durationSeconds: solved.durationSeconds,
                stopSignature,
                solvedAt: new Date()
              }
            }
          }
        );
      } catch (dbSaveErr) {
        logServerEvent('WARN', `POST /sequence MongoDB geometry save failed: ${dbSaveErr.message}`);
      }
    }

    const elapsed = Date.now() - startTs;
    logServerEvent(
      'SUCCESS',
      `POST /sequence solved [${solved.provider}]: ${solved.coordinates.length} coords, ${solved.distanceMeters}m (${(solved.distanceMeters / 1609.34).toFixed(1)}mi) in ${elapsed}ms`
    );

    return res.json({
      coordinates: solved.coordinates,
      distanceMeters: solved.distanceMeters,
      durationSeconds: solved.durationSeconds,
      isRoadSnapped: true,
      cached: false
    });
  } catch (err) {
    const elapsed = Date.now() - startTs;
    logServerEvent('ERROR', `POST /sequence failed after ${elapsed}ms: ${err.message}`);
    return res.status(503).json({ error: 'Route calculation unavailable: ' + err.message });
  }
});

/**
 * POST /api/route/active
 * Two-point route solve from current driver location to target stop (Valhalla w/ retry -> OSRM fallback).
 * Request: { start: [lng, lat], end: [lng, lat], costing?: string }
 * Response: { coordinates, distanceMeters, durationSeconds, instructions, isRoadSnapped: true }
 */
router.post('/active', requireAuth, async (req, res) => {
  const startTs = Date.now();
  try {
    const { start, end, costing = 'auto' } = req.body;
    if (!Array.isArray(start) || start.length < 2 || !Array.isArray(end) || end.length < 2) {
      logServerEvent('WARN', 'POST /active invalid payload: missing start or end coordinates');
      return res.status(400).json({ error: 'Must provide start [lng, lat] and end [lng, lat] coordinate pairs' });
    }

    const sLon = Number(start[0]), sLat = Number(start[1]);
    const eLon = Number(end[0]), eLat = Number(end[1]);

    logServerEvent('INFO', `POST /active processing leg [${sLon.toFixed(4)},${sLat.toFixed(4)}] -> [${eLon.toFixed(4)},${eLat.toFixed(4)}]`, {
      user: req.user?.sub || req.user?.id || req.user?.email || 'authenticated',
      costing
    });

    if (Math.abs(sLon - eLon) <= 1e-5 && Math.abs(sLat - eLat) <= 1e-5) {
      return res.json({
        coordinates: [[sLon, sLat], [eLon, eLat]],
        distanceMeters: 0,
        durationSeconds: 0,
        instructions: [{ instruction: 'Arrive at destination', streetNames: [], distanceMeters: 0, timeSeconds: 0, type: 4 }],
        isRoadSnapped: true
      });
    }

    const valhallaReq = {
      locations: [
        { lon: sLon, lat: sLat, type: 'break' },
        { lon: eLon, lat: eLat, type: 'break' }
      ],
      costing,
      directions_options: { units: 'kilometers', language: 'en-US' }
    };

    let vData = null;
    if (CONFIGURED_VALHALLA_URL) {
      vData = await fetchValhallaWithRetry(CONFIGURED_VALHALLA_URL, valhallaReq, { maxRetries: 1, timeoutMs: 5000 });
    }
    if (!vData?.trip?.legs?.[0] && CONFIGURED_VALHALLA_URL !== VALHALLA_FALLBACK) {
      vData = await fetchValhallaWithRetry(VALHALLA_FALLBACK, valhallaReq, { maxRetries: 2, timeoutMs: 7500 });
    }

    if (vData?.trip?.legs?.[0]) {
      const leg = vData.trip.legs[0];
      const coordinates = decodePolyline6(leg.shape);
      if (coordinates.length >= 2) {
        const distanceMeters = Math.round((vData.trip.summary?.length || 0) * 1000);
        const durationSeconds = Math.round(vData.trip.summary?.time || 0);
        const instructions = (leg.maneuvers || []).map((m) => ({
          instruction: m.instruction || 'Continue',
          streetNames: m.street_names || [],
          distanceMeters: Math.round((m.length || 0) * 1000),
          timeSeconds: Math.round(m.time || 0),
          type: m.type || 1
        }));

        const elapsed = Date.now() - startTs;
        logServerEvent('SUCCESS', `POST /active solved [valhalla]: ${coordinates.length} coords, ${distanceMeters}m, ${instructions.length} maneuvers in ${elapsed}ms`);

        return res.json({
          coordinates,
          distanceMeters,
          durationSeconds,
          instructions,
          isRoadSnapped: true
        });
      }
    }

    // Fallback to OSRM with turn-by-turn steps
    const osrmActive = await fetchOsrmRoute([[sLon, sLat], [eLon, eLat]], { includeSteps: true });
    if (osrmActive?.coordinates?.length >= 2) {
      const elapsed = Date.now() - startTs;
      logServerEvent('SUCCESS', `POST /active solved [osrm]: ${osrmActive.coordinates.length} coords, ${osrmActive.distanceMeters}m in ${elapsed}ms`);
      return res.json({
        coordinates: osrmActive.coordinates,
        distanceMeters: osrmActive.distanceMeters,
        durationSeconds: osrmActive.durationSeconds,
        instructions: osrmActive.instructions,
        isRoadSnapped: true
      });
    }

    logServerEvent('ERROR', 'POST /active both Valhalla and OSRM returned no valid route');
    return res.status(503).json({ error: 'Route calculation unavailable: Valhalla and OSRM unreachable' });
  } catch (err) {
    const elapsed = Date.now() - startTs;
    logServerEvent('ERROR', `POST /active failed after ${elapsed}ms: ${err.message}`);
    return res.status(503).json({ error: 'Route calculation unavailable: ' + err.message });
  }
});

module.exports = router;
module.exports.decodePolyline6 = decodePolyline6;
module.exports.encodePolyline6 = encodePolyline6;
module.exports.computeStopSignature = computeStopSignature;
module.exports.dedupeConsecutiveCoords = dedupeConsecutiveCoords;
module.exports.solveSequenceGeometry = solveSequenceGeometry;
module.exports.fetchOsrmRoute = fetchOsrmRoute;
