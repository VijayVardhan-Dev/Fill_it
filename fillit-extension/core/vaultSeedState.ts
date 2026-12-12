export const LEGACY_DOCUMENTS_KEY = 'fillit_vault_documents';
export const VAULT_SEEDED_KEY = 'fillit_vault_seeded';

export type VaultSeedDecision = 'return_existing' | 'skip_seeded' | 'skip_locked' | 'seed';

export function resolveVaultSeedDecision(params: {
  existingCount: number;
  alreadySeeded: boolean;
  lockEnabled: boolean;
  hasActiveKey: boolean;
}): VaultSeedDecision {
  if (params.existingCount > 0) return 'return_existing';
  if (params.alreadySeeded) return 'skip_seeded';
  if (params.lockEnabled && !params.hasActiveKey) return 'skip_locked';
  return 'seed';
}

export async function isVaultSeededFlag(): Promise<boolean> {
  try {
    if (typeof browser !== 'undefined' && browser.storage?.local) {
      const res = await browser.storage.local.get(VAULT_SEEDED_KEY);
      if (res[VAULT_SEEDED_KEY] === true) return true;
    }
  } catch {
    // Fallback below
  }
  try {
    return globalThis.localStorage?.getItem(VAULT_SEEDED_KEY) === '1';
  } catch {
    return false;
  }
}

export async function markVaultSeededFlag(): Promise<void> {
  try {
    if (typeof browser !== 'undefined' && browser.storage?.local) {
      await browser.storage.local.set({ [VAULT_SEEDED_KEY]: true });
    }
  } catch {
    // Ignore
  }
  try {
    globalThis.localStorage?.setItem(VAULT_SEEDED_KEY, '1');
  } catch {
    // Ignore
  }
}

export async function clearLegacyDocumentsKey(): Promise<void> {
  try {
    if (typeof browser !== 'undefined' && browser.storage?.local) {
      await browser.storage.local.remove(LEGACY_DOCUMENTS_KEY);
    }
  } catch {
    // Ignore
  }
  try {
    globalThis.localStorage?.removeItem(LEGACY_DOCUMENTS_KEY);
  } catch {
    // Ignore
  }
}
