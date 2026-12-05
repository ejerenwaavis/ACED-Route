import React, { useState, useEffect } from 'react';
import { UploadCloud, ListOrdered, Navigation, Clock, ShieldCheck } from 'lucide-react';
import Header from './components/Header';
import LoginScreen from './components/LoginModal';
import RegionDownloadPrompt from './components/RegionDownloadPrompt';
import UploadPage from './pages/UploadPage';
import SequencerPage from './pages/SequencerPage';
import NavigationPage from './pages/NavigationPage';
import HistoryPage from './pages/HistoryPage';
import { getUser, getToken, setToken, api } from './services/api';
import { routingService } from './services/routing';
import { useLanguage } from './utils/i18n';

export default function App() {
  const { t } = useLanguage();
  const [user, setUser] = useState(getUser());
  const [authNotice, setAuthNotice] = useState('');
  const [activeTab, setActiveTab] = useState('upload'); // 'upload' | 'sequencer' | 'navigation' | 'history'

  const [activeManifest, setActiveManifest] = useState(null);
  const [sequencedStops, setSequencedStops] = useState([]);
  const [pendingRegion, setPendingRegion] = useState(null);

  // Check for Capacitor deep link, Web query param token, and session-expiry events
  useEffect(() => {
    // 1. Web query param check (?token=...)
    const params = new URLSearchParams(window.location.search);
    const token = params.get('token');
    if (token) {
      setToken(token);
      setAuthNotice('');
      setUser(getUser());
      window.history.replaceState({}, document.title, window.location.pathname);
    }

    // 2. Automatic 401 / expired-JWT interception
    const handleAuthExpired = (e) => {
      setAuthNotice(e?.detail?.message || 'Your sign-in session expired. Please sign in again.');
      setUser(null);
    };
    const handleVisibilityCheck = () => {
      if (document.visibilityState === 'visible') {
        const current = getUser();
        if (!current && user) {
          setAuthNotice('Your sign-in session expired. Please sign in again.');
          setUser(null);
        }
      }
    };
    window.addEventListener('aced:auth-expired', handleAuthExpired);
    document.addEventListener('visibilitychange', handleVisibilityCheck);

    // 3. Capacitor native deep link check
    let appUrlListener = null;
    if (window.Capacitor) {
      import('@capacitor/app')
        .then(({ App: CapApp }) => {
          CapApp.addListener('appUrlOpen', async (data) => {
            try {
              const url = new URL(data.url);
              if (url.host === 'auth-callback') {
                const deepToken = url.searchParams.get('token');
                if (deepToken) {
                  setToken(deepToken);
                  setAuthNotice('');
                  setUser(getUser());
                  try {
                    const { Browser } = await import('@capacitor/browser');
                    await Browser.close();
                  } catch (_) {}
                }
              }
            } catch (e) {
              console.warn('Error parsing deep link url:', e);
            }
          }).then((h) => { appUrlListener = h; });
        })
        .catch(() => {});
    }

    return () => {
      window.removeEventListener('aced:auth-expired', handleAuthExpired);
      document.removeEventListener('visibilitychange', handleVisibilityCheck);
      if (appUrlListener && typeof appUrlListener.remove === 'function') {
        appUrlListener.remove();
      }
    };
  }, []);

  // Strict Authentication Gate: Never render internal app components if not authenticated
  if (!user) {
    return (
      <LoginScreen
        authNotice={authNotice}
        onLoginSuccess={() => {
          setAuthNotice('');
          setUser(getUser());
        }}
      />
    );
  }

  const checkAndPromptRegion = async (manifest) => {
    if (!manifest || !manifest.stops || !manifest.stops.length) return;
    try {
      const res = await api.detectRegion({ stops: manifest.stops });
      if (res.region) {
        const check = await routingService.checkRegion(res.region.id);
        if (!check.available) {
          setPendingRegion(res.region);
        } else {
          routingService.setActiveRegion(res.region.id);
        }
      }
    } catch (e) {
      console.warn('Region check error:', e);
    }
  };

  const handleManifestUploaded = (manifest) => {
    setActiveManifest(manifest);
    setSequencedStops(manifest.stops || []);
    setActiveTab('sequencer');
    checkAndPromptRegion(manifest);
  };

  const handleStartRoute = (stops) => {
    setSequencedStops(stops);
    setActiveTab('navigation');
  };

  const handleResumeRoute = (manifest) => {
    setActiveManifest(manifest);
    setSequencedStops(manifest.stops || []);
    if (manifest.status === 'in_progress') {
      setActiveTab('navigation');
    } else {
      setActiveTab('sequencer');
    }
    checkAndPromptRegion(manifest);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100vh' }}>
      <Header
        user={user}
        onAuthChange={(u) => {
          setUser(u);
        }}
        activeManifest={activeManifest}
        stops={sequencedStops}
        activeTab={activeTab}
      />

      {/* Navigation Bar */}
      <nav className="nav-tabs">
        <button
          className={`nav-tab ${activeTab === 'upload' ? 'active' : ''}`}
          onClick={() => setActiveTab('upload')}
        >
          <UploadCloud size={16} />
          <span>{t('upload')}</span>
        </button>

        <button
          className={`nav-tab ${activeTab === 'sequencer' ? 'active' : ''}`}
          onClick={() => {
            if (!activeManifest) {
              alert(t('pleaseUploadManifest'));
              return;
            }
            setActiveTab('sequencer');
          }}
        >
          <ListOrdered size={16} />
          <span>{t('sequencer')} {activeManifest ? `(${sequencedStops.length})` : ''}</span>
        </button>

        <button
          className={`nav-tab ${activeTab === 'navigation' ? 'active' : ''}`}
          onClick={() => {
            if (!activeManifest) {
              alert(t('pleaseUploadManifest'));
              return;
            }
            setActiveTab('navigation');
          }}
        >
          <Navigation size={16} />
          <span>{t('navigation')}</span>
        </button>

        <button
          className={`nav-tab ${activeTab === 'history' ? 'active' : ''}`}
          onClick={() => setActiveTab('history')}
        >
          <Clock size={16} />
          <span>{t('history')}</span>
        </button>
      </nav>

      {/* Main Content Pages */}
      <main style={{ flex: 1, paddingBottom: '2rem' }}>
        {activeTab === 'upload' && (
          <UploadPage onManifestUploaded={handleManifestUploaded} />
        )}

        {activeTab === 'sequencer' && activeManifest && (
          <SequencerPage
            manifest={activeManifest}
            onStartRoute={handleStartRoute}
          />
        )}

        {activeTab === 'navigation' && activeManifest && (
          <NavigationPage
            manifest={activeManifest}
            stops={sequencedStops}
            onRouteComplete={() => setActiveTab('history')}
          />
        )}

        {activeTab === 'history' && (
          <HistoryPage onResumeRoute={handleResumeRoute} />
        )}
      </main>

      {pendingRegion && (
        <RegionDownloadPrompt
          region={pendingRegion}
          onDownloaded={(r) => {
            setPendingRegion(null);
            routingService.setActiveRegion(r.id);
          }}
          onDismiss={() => setPendingRegion(null)}
        />
      )}
    </div>
  );
}
