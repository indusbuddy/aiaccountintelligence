/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { BuyingSignal } from '../types';

export interface SignalRefreshResult {
  accountId: string;
  accountName: string;
  newSignals: BuyingSignal[];
  groundingSources?: Array<{ title: string; url: string }>;
  previousScore: number;
  scoreDelta: number;
  newScore: number;
  summary: string;
  timestamp: string;
}

export interface RefreshSignalsSummary {
  refreshedCount: number;
  totalNewSignalsCount: number;
  results: SignalRefreshResult[];
  timestamp: string;
}

/**
 * Derives a clean email address from an owner string
 * e.g. "Samarth Patki (Indus Health Plus)" -> "samarth.patki@indushealthplus.com"
 */
export function deriveOwnerEmail(owner: string, createdByEmail?: string): string {
  if (owner) {
    const matchEmail = owner.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
    if (matchEmail) return matchEmail[1].toLowerCase().trim();

    const namePart = owner.split('(')[0].trim().toLowerCase();
    const parts = namePart.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0]}.${parts[parts.length - 1]}@indushealthplus.com`;
    } else if (parts.length === 1 && parts[0].includes('@')) {
      return parts[0].toLowerCase().trim();
    } else if (parts.length === 1 && parts[0] !== 'unassigned' && parts[0] !== 'team') {
      return `${parts[0]}@indushealthplus.com`;
    }
  }

  if (createdByEmail && createdByEmail.includes('@')) {
    return createdByEmail.toLowerCase().trim();
  }

  return 'owner@indushealthplus.com';
}
