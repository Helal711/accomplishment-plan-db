import { getElectronDesktopAPI } from './electronBridge';
import { ElectronDesktopAdapter } from './adapters/electronDesktopAdapter';
import { WebFirebaseAdapter } from './adapters/webFirebaseAdapter';
import { IDataRepository } from './types';

let cachedRepo: IDataRepository | null = null;
let cachedDesktopAdapter: ElectronDesktopAdapter | null = null;

/**
 * Runtime Data Repository Factory.
 * - Returns `ElectronDesktopAdapter` when running inside the Electron Windows Desktop runtime.
 * - Returns `WebFirebaseAdapter` on the Web App (GitHub Pages / browser / Android WebView),
 *   introducing zero SQLite or Electron dependencies to the Web runtime.
 */
export function getDataRepository(): IDataRepository {
  if (cachedRepo) {
    return cachedRepo;
  }

  const desktopApi = getElectronDesktopAPI();
  if (desktopApi) {
    cachedDesktopAdapter = new ElectronDesktopAdapter(desktopApi);
    cachedRepo = cachedDesktopAdapter;
    return cachedRepo;
  }

  cachedRepo = new WebFirebaseAdapter();
  return cachedRepo;
}

export function getDesktopAdapter(): ElectronDesktopAdapter | null {
  getDataRepository();
  return cachedDesktopAdapter;
}

export function notifyDesktopRepositoryRefresh(
  scope: 'tasks' | 'accounts' | 'statuses' | 'categories' | 'all' = 'all'
): void {
  cachedDesktopAdapter?.emitLocalChange(scope);
}
