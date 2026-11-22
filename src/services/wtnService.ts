import { apiFetch } from './api';

export interface WtnSyncItem {
  _id: string;
  kind: 'person' | 'category';
  key: string;
  label?: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  nextAttemptAt?: string;
  lastError?: string;
  sentAt?: string;
  updatedAt: string;
}

export interface WtnStatus {
  enabled: boolean;
  missingConfig: string[];
  counts: { kind: 'person' | 'category'; status: 'pending' | 'sent' | 'failed'; count: number }[];
  problems: WtnSyncItem[];
  ratingsPulledAt: string | null;
  playersWithTennisId: number;
}

const API_URL = import.meta.env.VITE_API_URL || 'https://zta-backend-y10h.onrender.com';

const authToken = () => {
  try {
    const user = localStorage.getItem('user');
    if (user) return JSON.parse(user).token as string;
  } catch { /* ignore */ }
  return localStorage.getItem('token');
};

export const wtnService = {
  async getStatus(): Promise<WtnStatus> {
    const res = await apiFetch('/wtn/status');
    return res.data;
  },

  async retry(id: string) {
    return apiFetch(`/wtn/items/${id}/retry`, { method: 'POST' });
  },

  async enqueueAll(): Promise<{ players: number; categories: number }> {
    const res = await apiFetch('/wtn/enqueue-all', { method: 'POST' });
    return res.data;
  },

  async runNow(withRatings = false) {
    const res = await apiFetch(`/wtn/run${withRatings ? '?ratings=1' : ''}`, { method: 'POST' });
    return res.data;
  },

  /** Download one of the historic files (players.csv, matches.csv, report.txt). */
  async downloadExport(file: 'players.csv' | 'matches.csv' | 'report.txt') {
    const res = await fetch(`${API_URL}/api/wtn/export/${file}`, {
      headers: { Authorization: `Bearer ${authToken()}` },
    });
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ZTA-WTN-${file}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  },
};
