import { app, BrowserWindow, safeStorage, shell } from 'electron';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DesktopLocalStore } from './db/localStore';
import { registerDesktopIpcHandlers } from './ipc/handlers';

const APP_USER_MODEL_ID = 'com.helal.accomplishmentplandb.desktop';

const ALLOWED_OAUTH_HOSTS = new Set([
  'accounts.google.com',
  'accomplishment-plan-db.firebaseapp.com',
  'apis.google.com',
]);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

let mainWindow: BrowserWindow | null = null;
let localStore: DesktopLocalStore | null = null;
let staticServer: http.Server | null = null;

/**
 * Serves the packaged Vite renderer bundle strictly on localhost (127.0.0.1) so that
 * Firebase Auth (including Google Sign-In popups) runs on an authorized `http://localhost`
 * origin rather than `file://`, while confining all file reads strictly within `rendererDir`.
 */
function startPackagedRendererServer(rendererDir: string): Promise<string> {
  const baseDir = path.resolve(rendererDir);
  const basePrefix = baseDir + path.sep;

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const parsedUrl = new URL(req.url || '/', 'http://localhost');
        let pathname = decodeURIComponent(parsedUrl.pathname);

        // Strip Vite GitHub Pages base path if present so identical dist/ works seamlessly
        if (pathname.startsWith('/accomplishment-plan-db/')) {
          pathname = pathname.slice('/accomplishment-plan-db'.length);
        } else if (pathname === '/accomplishment-plan-db') {
          pathname = '/';
        }

        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        let targetPath = path.resolve(baseDir, relPath);

        // Strict path confinement check
        if (!targetPath.startsWith(basePrefix) || !fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
          targetPath = path.resolve(baseDir, 'index.html');
        }

        const ext = path.extname(targetPath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        fs.createReadStream(targetPath).pipe(res);
      } catch {
        res.writeHead(400);
        res.end('Bad Request');
      }
    });

    server.on('error', reject);
    // Bind strictly to loopback interface (127.0.0.1) so no external host can connect
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local loopback server.'));
        return;
      }
      staticServer = server;
      resolve(`http://localhost:${addr.port}/accomplishment-plan-db/`);
    });
  });
}

function isAllowedPopupUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      return true;
    }
    if (ALLOWED_OAUTH_HOSTS.has(parsed.hostname)) {
      return true;
    }
    if (parsed.hostname.endsWith('.firebaseapp.com') || parsed.hostname.endsWith('.google.com')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function resolveAppIconPath(): string | undefined {
  const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const candidates = [
    // Packaged Windows/Electron app (unpacked outside app.asar so native Win32 icon loader reads cleanly)
    path.join(process.resourcesPath, 'app.asar.unpacked', 'assets', iconFile),
    path.join(app.getAppPath(), 'assets', iconFile),
    // Development run (`desktop/dist-electron/main.js` -> `desktop/assets/`)
    path.resolve(__dirname, '..', 'assets', iconFile),
    // Fallback to PNG if ICO missing on non-Windows host
    path.join(process.resourcesPath, 'app.asar.unpacked', 'assets', 'icon.png'),
    path.resolve(__dirname, '..', 'assets', 'icon.png'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function createMainWindow(): Promise<void> {
  const userDataDir = path.join(app.getPath('userData'), 'offline-store');

  localStore = new DesktopLocalStore({
    userDataDir,
    safeStorage,
    allowTestFallback: process.env.ELECTRON_ALLOW_TEST_KEY === '1',
  });
  registerDesktopIpcHandlers(localStore);

  const preloadPath = path.join(__dirname, 'preload.js');
  const windowIconPath = resolveAppIconPath();

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 620,
    title: 'Accomplishment Plan DB',
    ...(windowIconPath ? { icon: windowIconPath } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  // Allow Firebase Google Sign-In popups cleanly while blocking arbitrary untrusted popups
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedPopupUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 680,
          ...(windowIconPath ? { icon: windowIconPath } : {}),
          autoHideMenuBar: true,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    if (url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const devUrl = process.env.ELECTRON_DEV_URL;
  if (devUrl) {
    await mainWindow.loadURL(devUrl);
  } else {
    const packagedRenderer = path.join(app.getAppPath(), 'renderer');
    const localDistFallback = path.resolve(__dirname, '..', '..', 'dist');
    const rendererDir = fs.existsSync(packagedRenderer) ? packagedRenderer : localDistFallback;
    const localUrl = await startPackagedRendererServer(rendererDir);
    await mainWindow.loadURL(localUrl);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Enforce single desktop instance so SQLite lock ownership and sync loops stay clean
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    if (process.platform === 'win32') {
      app.setAppUserModelId(APP_USER_MODEL_ID);
    }
    void createMainWindow();
  });

  app.on('window-all-closed', () => {
    if (staticServer) {
      staticServer.close();
      staticServer = null;
    }
    if (localStore) {
      localStore.close();
      localStore = null;
    }
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
