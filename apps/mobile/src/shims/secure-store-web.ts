// HoleA.I: expo-secure-store for the web build (/m), which Metro resolves here for the web platform. A browser
// has no keychain, so the values live in this site's localStorage. The phone builds keep the real store.
export type SecureStoreOptions = {
  keychainAccessible?: number;
  keychainService?: string;
  requireAuthentication?: boolean;
};

export const AFTER_FIRST_UNLOCK = 0;
export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 1;
export const ALWAYS = 2;
export const WHEN_PASSCODE_SET_THIS_DEVICE_ONLY = 3;
export const ALWAYS_THIS_DEVICE_ONLY = 4;
export const WHEN_UNLOCKED = 5;
export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 6;

const PREFIX = "openbot.secure.";

// The keychain service is part of the name, as on a phone. Without it, locked-keychain's "write the new item,
// then delete the old one" deleted the value it had just written: the web app signed out on every reload.
function storageKey(key: string, options?: SecureStoreOptions): string {
  return options?.keychainService ? `${PREFIX}${options.keychainService}.${key}` : PREFIX + key;
}

export function getItem(key: string, options?: SecureStoreOptions): string | null {
  return localStorage.getItem(storageKey(key, options));
}

export function setItem(key: string, value: string, options?: SecureStoreOptions): void {
  localStorage.setItem(storageKey(key, options), value);
}

export async function getItemAsync(key: string, options?: SecureStoreOptions): Promise<string | null> {
  return getItem(key, options);
}

export async function setItemAsync(key: string, value: string, options?: SecureStoreOptions): Promise<void> {
  setItem(key, value, options);
}

export async function deleteItemAsync(key: string, options?: SecureStoreOptions): Promise<void> {
  localStorage.removeItem(storageKey(key, options));
}

export async function isAvailableAsync(): Promise<boolean> {
  return true;
}

export function canUseBiometricAuthentication(): boolean {
  return false;
}
