import { useCallback, useEffect, useState } from 'react';

import {
  type VoiceInputDataSnapshot,
  type VoiceInputHistoryEntry,
} from '../../shared/voiceInputData';

export type { VoiceInputHistoryEntry };

export function getVoiceInputHistory(limit?: number): VoiceInputHistoryEntry[] {
  try {
    const history = window.electronAPI.voiceInput.getHistory(limit);
    return Array.isArray(history) ? history : [];
  } catch {
    return [];
  }
}

export function getVoiceInputHistoryForRefinement(): VoiceInputHistoryEntry[] {
  try {
    const history = window.electronAPI.voiceInput.getHistoryForRefinement();
    return Array.isArray(history) ? history : [];
  } catch {
    return [];
  }
}

export function recordVoiceInputHistory(text: string): string | null {
  try {
    return window.electronAPI.voiceInput.recordHistory(text);
  } catch {
    return null;
  }
}

export function updateVoiceInputHistoryEntry(id: string, text: string, rawText?: string): void {
  try {
    window.electronAPI.voiceInput.updateHistoryEntry(id, text, rawText);
  } catch {
  }
}

export function deleteVoiceInputHistoryEntry(id: string): void {
  try {
    window.electronAPI.voiceInput.deleteHistoryEntry(id);
  } catch {
  }
}

export function useVoiceInputHistory(): {
  entries: VoiceInputHistoryEntry[];
  deleteEntry: (id: string) => void;
} {
  const [entries, setEntries] = useState<VoiceInputHistoryEntry[]>(() =>
    getVoiceInputHistory(),
  );

  const syncFromSnapshot = useCallback((snapshot?: VoiceInputDataSnapshot) => {
    setEntries(Array.isArray(snapshot?.history) ? snapshot.history : getVoiceInputHistory());
  }, []);

  const deleteEntry = useCallback((id: string) => {
    deleteVoiceInputHistoryEntry(id);
    setEntries(getVoiceInputHistory());
  }, []);

  useEffect(() => window.electronAPI.voiceInput.onDataChanged(syncFromSnapshot), [syncFromSnapshot]);

  return {
    entries,
    deleteEntry,
  };
}
