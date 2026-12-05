import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  PackagingDraft,
  addDraftPhoto,
  mergePackagingDraftPatch,
  pruneStalePackagingDrafts,
} from '../utils/packagingDraft';

interface PackagingDraftState {
  drafts: Record<string, PackagingDraft>;
  patchDraft: (key: string, patch: Partial<PackagingDraft>) => void;
  addPhoto: (key: string, url: string) => void;
  setVideoUrl: (key: string, url: string | null) => void;
  clearDraft: (key: string) => void;
  pruneStale: (maxAgeMs?: number) => void;
}

export const usePackagingDraftStore = create<PackagingDraftState>()(
  persist(
    (set) => ({
      drafts: {},

      patchDraft: (key, patch) => {
        if (!key) return;
        set((state) => ({
          drafts: {
            ...state.drafts,
            [key]: mergePackagingDraftPatch(state.drafts[key], patch),
          },
        }));
      },

      addPhoto: (key, url) => {
        if (!key || !url?.trim()) return;
        set((state) => {
          const prev = state.drafts[key];
          const nextPhotos = addDraftPhoto(prev?.photos ?? [], url);
          return {
            drafts: {
              ...state.drafts,
              [key]: mergePackagingDraftPatch(prev, { photos: nextPhotos }),
            },
          };
        });
      },

      setVideoUrl: (key, url) => {
        if (!key) return;
        set((state) => ({
          drafts: {
            ...state.drafts,
            [key]: mergePackagingDraftPatch(state.drafts[key], { videoUrl: url }),
          },
        }));
      },

      clearDraft: (key) => {
        if (!key) return;
        set((state) => {
          if (!(key in state.drafts)) return state;
          const next = { ...state.drafts };
          delete next[key];
          return { drafts: next };
        });
      },

      pruneStale: (maxAgeMs) => {
        set((state) => ({
          drafts: pruneStalePackagingDrafts(state.drafts, Date.now(), maxAgeMs),
        }));
      },
    }),
    {
      name: 'spinzo-packaging-drafts-v1',
      storage: createJSONStorage(() => AsyncStorage),
      partialize: (state) => ({ drafts: state.drafts }),
    }
  )
);
