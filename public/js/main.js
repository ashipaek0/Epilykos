import { initTheme, toggleTheme } from './theme.js';
import { loadDashboardConfig } from './dashboard.js';
import { updateWithState } from './updater.js';
import { connectWebSocket, loadInitialState, loadCachedAt, setupBackgroundSync, liveWithin } from './ws-manager.js';

let configLoadAttempts = 0;
const MAX_CONFIG_ATTEMPTS = 3;

async function loadConfigWithRetry() {
  try {
    await loadDashboardConfig();
    console.debug('Dashboard config loaded successfully');

    // 1. Load cached state instantly (from IndexedDB) — zero wait
    const cached = await loadInitialState();
    if (cached) {
      console.debug('Applying cached state from IndexedDB');
      // Marked with the time it was received, so a copy from this morning says so.
      updateWithState(cached, { at: (await loadCachedAt()) ?? 0 });
    }

    // 2. Connect WebSocket (with auto-reconnect and background handling)
    connectWebSocket({
      onMessage: (state) => updateWithState(state),
      onOpen: async () => {
        // Fetch fresh API data on connect
        const { updateAllComponents } = await import('./updater.js');
        updateAllComponents();
      },
      // Back from the background: the state over HTTP at once, while the live connection comes back.
      onResume: async () => {
        const { updateAllComponents } = await import('./updater.js');
        updateAllComponents();
      }
    });

    // 3. Setup background sync (SW periodic + visibility change)
    setupBackgroundSync();

    // The annual recap: its link, its January banner and /?recap=YYYY (loaded only now, and only its entry points).
    import('./recap/entry.js').then(m => m.initRecapEntry()).catch(e => console.warn('[recap] entry failed:', e));

    // 4. Fallback poll every 30s, for when the live connection is down or has
    // gone quiet. While it is delivering, asking again only makes the box
    // build the same page twice.
    setInterval(async () => {
      if (liveWithin(30000)) return;
      const { updateAllComponents } = await import('./updater.js');
      updateAllComponents();
    }, 30000);
  } catch (err) {
    console.error(`Failed to load dashboard config (attempt ${configLoadAttempts + 1}/${MAX_CONFIG_ATTEMPTS}):`, err);
    configLoadAttempts++;
    if (configLoadAttempts < MAX_CONFIG_ATTEMPTS) {
      setTimeout(loadConfigWithRetry, 2000);
    } else {
      const container = document.getElementById('dashboard-container');
      if (container) {
        container.innerHTML = '<div class="error" style="padding:2rem;text-align:center;color:#ef4444;">Unable to load dashboard configuration after multiple attempts. Please check server logs.</div>';
      }
    }
  }
}

// Show loading indicator
const container = document.getElementById('dashboard-container');
if (container) {
  container.innerHTML = '<div style="text-align:center; padding:2rem;">Loading dashboard...</div>';
}

initTheme();
loadConfigWithRetry();
const themeToggle = document.getElementById('theme-toggle');
if (themeToggle) themeToggle.addEventListener('click', toggleTheme);
