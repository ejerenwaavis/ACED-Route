import { Capacitor } from '@capacitor/core';

// ACED Route API Service
// Default production endpoint per requirement: route.aceddivision.com
const DEFAULT_API_BASE = 'https://route.aceddivision.com';

export const getApiBase = () => {
  const saved = localStorage.getItem('aced_api_base');
  if (saved) return saved;

  // On native mobile devices (Capacitor), default strictly to production server
  if (Capacitor.isNativePlatform()) {
    return DEFAULT_API_BASE;
  }

  return (
    window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
      ? 'http://localhost:3000'
      : (window.location.pathname.startsWith('/acedroute')
          ? `${window.location.origin}/acedroute`
          : DEFAULT_API_BASE)
  );
};

export const setApiBase = (url) => {
  localStorage.setItem('aced_api_base', url);
};

export const getToken = () => localStorage.getItem('aced_jwt');
export const setToken = (t) => localStorage.setItem('aced_jwt', t);
export const removeToken = () => localStorage.removeItem('aced_jwt');

export const getUser = () => {
  const t = getToken();
  if (!t) return null;
  try {
    // Reject unsigned local dev tokens when pointing at a remote production server
    const base = getApiBase();
    const isLocalServer = base.includes('localhost') || base.includes('127.0.0.1');
    if (!isLocalServer && t.endsWith('.dev_signature_for_testing')) {
      removeToken();
      return null;
    }

    const parts = t.split('.');
    if (parts.length < 2 || !parts[1]) {
      removeToken();
      return null;
    }
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded));

    // Automatically clear expired JWTs so stale tokens never trap the UI in a fake logged-in state
    if (payload.exp && payload.exp * 1000 <= Date.now()) {
      removeToken();
      return null;
    }
    return payload;
  } catch (e) {
    removeToken();
    return null;
  }
};

async function request(path, options = {}) {
  const base = getApiBase();
  const token = getToken();

  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`${base}${path}`, {
    ...options,
    headers
  });

  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    removeToken();
    const authMsg = 'Your sign-in session expired. Please sign in with Google again.';
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('aced:auth-expired', { detail: { message: authMsg } }));
    }
    const err = new Error(authMsg);
    err.status = 401;
    err.statusText = res.statusText;
    err.response = data;
    throw err;
  }

  if (!res.ok) {
    const errorMsg = data.error || data.message || `HTTP ${res.status}`;
    const err = new Error(errorMsg);
    err.status = res.status;
    err.statusText = res.statusText;
    err.response = data;
    throw err;
  }
  return data;
}

export const api = {
  // Health
  checkHealth: () => request('/api/health'),

  // Manifests
  getManifests: () => request('/api/manifest'),
  getManifest: (id) => request(`/api/manifest/${id}`),
  uploadManifest: (routeDate, stops) =>
    request('/api/manifest', {
      method: 'POST',
      body: JSON.stringify({ routeDate, stops })
    }),
  getSuggestedOrder: (id) => request(`/api/manifest/${id}/suggest`),
  reorderManifest: (id, stops) =>
    request(`/api/manifest/${id}/reorder`, {
      method: 'PATCH',
      body: JSON.stringify({ stops })
    }),
  updateStop: (id, stopIndex, data) =>
    request(`/api/manifest/${id}/stop/${stopIndex}`, {
      method: 'PATCH',
      body: JSON.stringify(data)
    }),
  completeManifest: (id, finalOrder) =>
    request(`/api/manifest/${id}/complete`, {
      method: 'POST',
      body: JSON.stringify({ finalOrder })
    }),

  // Brands
  findBrand: (tracking) => request(`/api/brand/find/${encodeURIComponent(tracking)}`),
  upsertBrand: (brandName, trackingPrefix) =>
    request('/api/brand', {
      method: 'POST',
      body: JSON.stringify({ brandName, trackingPrefix })
    }),

  // Valhalla / OSRM Routing Proxies
  calculateSequenceRoute: (stops, manifestId = null) =>
    request('/api/route/sequence', {
      method: 'POST',
      body: JSON.stringify(manifestId ? { stops, manifestId } : { stops })
    }),
  calculateActiveRoute: (start, end) =>
    request('/api/route/active', {
      method: 'POST',
      body: JSON.stringify({ start, end })
    }),

  // Offline Regions Catalog & Detection
  getRegions: () => request('/api/regions'),
  getRegion: (id) => request(`/api/regions/${id}`),
  detectRegion: (data) =>
    request('/api/regions/detect', {
      method: 'POST',
      body: JSON.stringify(data)
    })
};

export default api;
