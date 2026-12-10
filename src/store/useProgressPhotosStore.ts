/**
 * Progress photos store — Master Refactor Plan v3.1 §5.2 + §13.5.
 *
 * Local-first photo log. URIs point to our own copies (lib/progressPhotoFile):
 * a file in documentDirectory/progress-photos/ on native, a JPEG data URL on
 * the PWA. Older records may still hold a picker URI. The store keeps metadata
 * (caption, weight at time, date) so the user can scrub a trend.
 *
 * Privacy: §13.5 says `progressPhotos` defaults false on community
 * sharing. This store stays local-only — uploading to the community
 * requires a per-photo opt-in flag (`sharedToCommunity`).
 */

import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { secureStorage } from '../services/secureStorage';
import { discardProgressPhoto } from '../lib/progressPhotoFile';

export interface ProgressPhoto {
  id: string;
  /** Our durable copy: a documentDirectory file (native) or a data URL (web). */
  uri: string;
  /** YYYY-MM-DD. */
  date: string;
  caption?: string;
  /** Snapshot of weight at the time, if the user typed one. */
  weightLb?: number;
  /** Per-photo community share flag. Defaults false. */
  sharedToCommunity?: boolean;
  createdAt: string;
}

interface PhotosState {
  photos: ProgressPhoto[];
}

interface PhotosActions {
  addPhoto: (input: Omit<ProgressPhoto, 'id' | 'createdAt'>) => ProgressPhoto;
  removePhoto: (id: string) => void;
  updatePhoto: (id: string, patch: Partial<ProgressPhoto>) => void;
  toggleShare: (id: string) => void;
  clearAll: () => void;
}

function uid() {
  return `photo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

export const useProgressPhotosStore = create<PhotosState & PhotosActions>()(
  persist(
    (set, get) => ({
      photos: [],

      addPhoto: (input) => {
        const photo: ProgressPhoto = {
          ...input,
          id: uid(),
          createdAt: new Date().toISOString(),
          sharedToCommunity: input.sharedToCommunity ?? false,
        };
        set({ photos: [photo, ...get().photos] });
        return photo;
      },

      removePhoto: (id) => {
        const gone = get().photos.find((p) => p.id === id);
        set({ photos: get().photos.filter((p) => p.id !== id) });
        if (gone) void discardProgressPhoto(gone.uri);
      },

      updatePhoto: (id, patch) =>
        set({
          photos: get().photos.map((p) =>
            p.id === id ? { ...p, ...patch } : p,
          ),
        }),

      toggleShare: (id) =>
        set({
          photos: get().photos.map((p) =>
            p.id === id
              ? { ...p, sharedToCommunity: !p.sharedToCommunity }
              : p,
          ),
        }),

      clearAll: () => {
        const all = get().photos;
        set({ photos: [] });
        for (const p of all) void discardProgressPhoto(p.uri);
      },
    }),
    {
      name: 'peptalk-progress-photos-v1',
      storage: createJSONStorage(() => secureStorage),
    },
  ),
);
