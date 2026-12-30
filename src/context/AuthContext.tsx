import React, { createContext, useContext, useEffect, useState, ReactNode, useCallback, useRef } from 'react';
import {
  User,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
} from 'firebase/auth';
import { auth, googleProvider } from '../firebase/config';
import { initializeUserWorkspace } from '../firebase/db';
import {
  DesktopLogoutCheckResult,
  DesktopSessionUnlockResult,
  getElectronDesktopAPI,
} from '../data/electronBridge';

export interface AppUser {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}

interface AuthContextType {
  currentUser: AppUser | null;
  loading: boolean;
  error: string | null;
  isOfflineSession: boolean;
  offlineEligibility: DesktopSessionUnlockResult | null;
  loginWithEmail: (email: string, pass: string) => Promise<void>;
  registerWithEmail: (email: string, pass: string) => Promise<void>;
  loginWithGoogle: () => Promise<void>;
  unlockOfflineSession: () => Promise<boolean>;
  checkLogoutStatus: () => Promise<DesktopLogoutCheckResult>;
  logout: (options?: { purgeLocalCache?: boolean }) => Promise<void>;
  clearError: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

function mapFirebaseUser(user: User): AppUser {
  return {
    uid: user.uid,
    email: user.email,
    displayName: user.displayName,
    photoURL: user.photoURL,
  };
}

export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [currentUser, setCurrentUser] = useState<AppUser | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [isOfflineSession, setIsOfflineSession] = useState<boolean>(false);
  const isOfflineSessionRef = useRef<boolean>(false);
  isOfflineSessionRef.current = isOfflineSession;
  const [offlineEligibility, setOfflineEligibility] =
    useState<DesktopSessionUnlockResult | null>(null);

  const refreshOfflineEligibility = useCallback(async () => {
    const api = getElectronDesktopAPI();
    if (!api) return;
    try {
      const eligibility = await api.auth.getOfflineEligibility();
      setOfflineEligibility(eligibility);
    } catch (err) {
      console.warn('[AuthContext] Failed to check offline eligibility:', err);
      setOfflineEligibility({
        allowed: false,
        reason: 'Unable to verify offline session eligibility. Please sign in online.',
      });
    }
  }, []);

  useEffect(() => {
    const api = getElectronDesktopAPI();

    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (user) {
        const mapped = mapFirebaseUser(user);
        if (api) {
          try {
            // Register active desktop session in Electron Main Process BEFORE rendering Dashboard
            await api.auth.recordOnlineLogin(mapped);
          } catch (err) {
            console.error('[AuthContext] Failed to record desktop online login:', err);
          }
        }
        setCurrentUser(mapped);
        setIsOfflineSession(false);
        setLoading(false);

        // Only run eager workspace init on Electron Desktop; Web/Android WebView initializes
        // via FirestoreDataContext after confirming empty server snapshots (saves ~180 reads/load).
        if (api && (typeof navigator === 'undefined' || navigator.onLine)) {
          try {
            await initializeUserWorkspace(user.uid);
          } catch (err) {
            console.error('Workspace init error:', err);
          }
        }
      } else {
        setCurrentUser((prev) => (isOfflineSessionRef.current ? prev : null));
        if (api) {
          await refreshOfflineEligibility();
        }
        setLoading(false);
      }
    });

    return () => unsubscribe();
  }, [refreshOfflineEligibility]);

  const loginWithEmail = async (email: string, pass: string) => {
    try {
      setError(null);
      await signInWithEmailAndPassword(auth, email.trim(), pass);
    } catch (err: any) {
      console.error('Email sign-in error:', err);
      setError(formatAuthError(err.code || err.message));
      throw err;
    }
  };

  const registerWithEmail = async (email: string, pass: string) => {
    try {
      setError(null);
      await createUserWithEmailAndPassword(auth, email.trim(), pass);
    } catch (err: any) {
      console.error('Email registration error:', err);
      setError(formatAuthError(err.code || err.message));
      throw err;
    }
  };

  const loginWithGoogle = async () => {
    try {
      setError(null);
      await signInWithPopup(auth, googleProvider);
    } catch (err: any) {
      console.error('Google sign-in error:', err);
      if (err.code !== 'auth/popup-closed-by-user') {
        setError(formatAuthError(err.code || err.message));
      }
      throw err;
    }
  };

  const unlockOfflineSession = async (): Promise<boolean> => {
    const api = getElectronDesktopAPI();
    if (!api) return false;
    try {
      setError(null);
      const result = await api.auth.unlockOfflineSession();
      setOfflineEligibility(result);
      if (result.allowed && result.profile) {
        setCurrentUser({
          uid: result.profile.uid,
          email: result.profile.email,
          displayName: result.profile.displayName,
          photoURL: result.profile.photoURL,
        });
        setIsOfflineSession(true);
        return true;
      }
      if (result.reason) {
        setError(result.reason);
      }
      return false;
    } catch (err: any) {
      setError(err?.message || 'Unable to unlock offline desktop session.');
      return false;
    }
  };

  const checkLogoutStatus = async (): Promise<DesktopLogoutCheckResult> => {
    const api = getElectronDesktopAPI();
    if (!api || !currentUser) {
      return { pendingCount: 0, failedCount: 0, conflictCount: 0 };
    }
    try {
      return await api.auth.checkLogoutStatus(currentUser.uid);
    } catch {
      return { pendingCount: 0, failedCount: 0, conflictCount: 0 };
    }
  };

  const logout = async (options?: { purgeLocalCache?: boolean }) => {
    try {
      setError(null);
      const api = getElectronDesktopAPI();
      const activeUid = currentUser?.uid;

      if (api && activeUid) {
        // Always disable offline auto-unlock and enforce local data policy on sign-out
        await api.auth.logout(activeUid, Boolean(options?.purgeLocalCache));
      }

      setIsOfflineSession(false);
      setCurrentUser(null);

      try {
        await signOut(auth);
      } catch (signOutErr) {
        // Allow local desktop sign-out to complete even while offline
        console.warn('[AuthContext] Remote Firebase signOut warning (may be offline):', signOutErr);
      }

      if (api) {
        await refreshOfflineEligibility();
      }
    } catch (err: any) {
      console.error('Sign-out error:', err);
      setError(err.message);
    }
  };

  const clearError = () => setError(null);

  return (
    <AuthContext.Provider
      value={{
        currentUser,
        loading,
        error,
        isOfflineSession,
        offlineEligibility,
        loginWithEmail,
        registerWithEmail,
        loginWithGoogle,
        unlockOfflineSession,
        checkLogoutStatus,
        logout,
        clearError,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

function formatAuthError(code: string): string {
  switch (code) {
    case 'auth/invalid-email':
      return 'Invalid email address format.';
    case 'auth/user-not-found':
      return 'No account found with this email.';
    case 'auth/wrong-password':
    case 'auth/invalid-credential':
      return 'Invalid email or password.';
    case 'auth/email-already-in-use':
      return 'An account already exists with this email.';
    case 'auth/weak-password':
      return 'Password should be at least 6 characters.';
    case 'auth/popup-closed-by-user':
      return 'Google sign-in popup was closed.';
    case 'auth/network-request-failed':
      return 'Network error. Please check your internet connection.';
    default:
      return code || 'An error occurred during authentication.';
  }
}
