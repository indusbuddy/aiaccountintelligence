/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect } from 'react';
import { useApp } from '../context/AppContext';
import * as Lucide from 'lucide-react';

interface SignalsRefreshModalProps {
  isOpen: boolean;
  onClose: () => void;
  targetAccountId?: string | null;
}

function isSameLocalDay(isoDate?: string): boolean {
  if (!isoDate) return false;
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return false;
  return d.toDateString() === new Date().toDateString();
}

function getSourceHref(sourceStr: string, accountName: string): { href: string; label: string } {
  const clean = String(sourceStr || '').trim();
  const urlMatch = clean.match(/https?:\/\/[^\s)]+/i);
  const href = urlMatch
    ? urlMatch[0]
    : `https://www.google.com/search?q=${encodeURIComponent(`${accountName} ${clean}`)}`;
  const label = clean.replace(/\s*\(https?:\/\/[^\s)]+\)/i, '').trim() || clean;
  return { href, label };
}

export const SignalsRefreshModal: React.FC<SignalsRefreshModalProps> = ({
  isOpen,
  onClose,
  targetAccountId
}) => {
  const {
    accounts,
    refreshAccountSignals,
    isRefreshingSignals,
    lastSignalsRefreshSummary,
    clearSignalsRefreshSummary,
    navigate
  } = useApp();

  const [selectedScope, setSelectedScope] = useState<'all' | 'single'>(targetAccountId ? 'single' : 'all');
  const [activeAccountScopeId, setActiveAccountScopeId] = useState<string>(targetAccountId || (accounts[0]?.id || ''));
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      clearSignalsRefreshSummary();
      setErrorMsg(null);
      setSelectedScope(targetAccountId ? 'single' : 'all');
      setActiveAccountScopeId(targetAccountId || (accounts[0]?.id || ''));
    }
  }, [isOpen, targetAccountId]);

  if (!isOpen) return null;

  const targetAccount = accounts.find(a => a.id === (selectedScope === 'single' ? activeAccountScopeId : targetAccountId));
  const pendingTodayAccounts = accounts.filter(a => !isSameLocalDay(a.lastUpdated));
  const targetAlreadyRefreshedToday = targetAccount ? isSameLocalDay(targetAccount.lastUpdated) : false;

  const handleClose = () => {
    clearSignalsRefreshSummary();
    setErrorMsg(null);
    onClose();
  };

  const handleStartRefresh = async (forceAll = false) => {
    setErrorMsg(null);
    clearSignalsRefreshSummary();

    let targetIds: string[] | undefined;
    if (selectedScope === 'single' && activeAccountScopeId) {
      targetIds = [activeAccountScopeId];
    } else if (!forceAll && pendingTodayAccounts.length > 0 && pendingTodayAccounts.length < accounts.length) {
      targetIds = pendingTodayAccounts.map(a => a.id);
    }

    try {
      await refreshAccountSignals(targetIds);
    } catch (err: any) {
      console.error('Failed to refresh signals:', err);
      setErrorMsg(err?.message || 'Failed to fetch live signals from Gemini Search.');
    }
  };

  const handleNavigateToAccount = (accountId: string) => {
    clearSignalsRefreshSummary();
    navigate('accounts', accountId, 'research');
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-fade-in">
      <div className="bg-white w-full max-w-3xl rounded-2xl shadow-2xl border border-gray-100 overflow-hidden flex flex-col max-h-[90vh] animate-scale-in">

        {/* Header */}
        <div className="px-6 py-4.5 bg-[#091540] text-white flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-blue-500/20 text-[#2563FF] rounded-xl border border-blue-400/20">
              <Lucide.Radio className="w-5 h-5 text-amber-400 animate-pulse" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base font-bold text-white tracking-tight">
                  Refresh Live Account Signals
                </h3>
                <span className="text-[10px] uppercase font-mono px-2 py-0.5 rounded-full bg-emerald-400/20 text-emerald-300 font-extrabold border border-emerald-400/30">
                  Gemini + Google Search
                </span>
              </div>
              <p className="text-xs text-slate-300 mt-0.5">
                Fetch the latest corporate news, hiring expansion, wellness initiatives, and HR signals directly into your accounts.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="p-1.5 text-slate-400 hover:text-white hover:bg-white/10 rounded-lg transition-colors cursor-pointer"
          >
            <Lucide.X className="w-4 h-4" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-6 overflow-y-auto space-y-6 flex-1 text-slate-800">

          {errorMsg && (
            <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-start gap-2.5">
              <Lucide.AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <div>
                <span className="font-bold block">Signal Refresh Error</span>
                <span>{errorMsg}</span>
              </div>
            </div>
          )}

          {/* Scope Selection */}
          {!lastSignalsRefreshSummary && !isRefreshingSignals && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <label className="text-[11px] uppercase font-bold tracking-wider text-gray-500 block">
                  Select Refresh Scope
                </label>
                <span className="text-[10px] font-bold text-slate-500 bg-slate-100 px-2.5 py-0.5 rounded-full">
                  {pendingTodayAccounts.length} of {accounts.length} pending today
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setSelectedScope('all')}
                  className={`p-4 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between gap-2 ${
                    selectedScope === 'all'
                      ? 'border-[#091540] bg-slate-50 ring-1 ring-[#091540]'
                      : 'border-slate-200 hover:bg-slate-50/60'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Lucide.Layers className="w-4 h-4 text-[#2563FF]" />
                      <span className="text-xs font-bold text-[#091540]">All Target Accounts</span>
                    </div>
                    {selectedScope === 'all' && <Lucide.CheckCircle2 className="w-4 h-4 text-emerald-600" />}
                  </div>
                  <p className="text-[11px] text-gray-500 leading-snug">
                    {pendingTodayAccounts.length > 0 && pendingTodayAccounts.length < accounts.length
                      ? `Refresh ${pendingTodayAccounts.length} account(s) not yet updated today.`
                      : `Search and update the latest public corporate health & HR signals across all ${accounts.length} active accounts.`}
                  </p>
                  <span className="text-[10px] font-mono text-gray-400 truncate">
                    Accounts: {accounts.map(a => a.name.split(' ')[0]).join(', ')}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setSelectedScope('single')}
                  className={`p-4 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between gap-2 ${
                    selectedScope === 'single'
                      ? 'border-[#091540] bg-slate-50 ring-1 ring-[#091540]'
                      : 'border-slate-200 hover:bg-slate-50/60'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Lucide.Building2 className="w-4 h-4 text-[#2563FF]" />
                      <span className="text-xs font-bold text-[#091540]">Specific Target Account</span>
                    </div>
                    {selectedScope === 'single' && <Lucide.CheckCircle2 className="w-4 h-4 text-emerald-600" />}
                  </div>
                  <p className="text-[11px] text-gray-500 leading-snug">
                    Run a focused live Google Search signal refresh for one selected company.
                  </p>
                  {selectedScope === 'single' && (
                    <div className="space-y-1.5">
                      <select
                        value={activeAccountScopeId}
                        onChange={(e) => setActiveAccountScopeId(e.target.value)}
                        className="mt-1 w-full text-xs font-semibold py-1.5 px-2.5 border border-slate-300 rounded-lg bg-white outline-hidden focus:ring-1 focus:ring-blue-500"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {accounts.map(a => (
                          <option key={a.id} value={a.id}>
                            {a.name} {isSameLocalDay(a.lastUpdated) ? '✓ (Refreshed Today)' : ''}
                          </option>
                        ))}
                      </select>
                      {targetAlreadyRefreshedToday && (
                        <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded">
                          <Lucide.Check className="w-3 h-3" /> Already refreshed today — you can still run again
                        </span>
                      )}
                    </div>
                  )}
                </button>
              </div>

              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => handleStartRefresh(false)}
                  disabled={isRefreshingSignals || accounts.length === 0}
                  className="w-full py-3.5 px-5 bg-[#091540] hover:bg-[#152a6d] active:scale-[0.99] text-white font-bold text-xs rounded-xl shadow-lg transition-all flex items-center justify-center gap-2.5 cursor-pointer disabled:opacity-50"
                >
                  <Lucide.RefreshCw className="w-4 h-4 text-amber-400" />
                  <span>
                    {selectedScope === 'all'
                      ? (pendingTodayAccounts.length > 0 && pendingTodayAccounts.length < accounts.length
                        ? `Refresh Pending Today (${pendingTodayAccounts.length} Accounts)`
                        : `Refresh Live Signals (All ${accounts.length} Accounts)`)
                      : `Refresh Live Signals (${targetAccount?.name || 'Selected Account'})`}
                  </span>
                </button>
              </div>
            </div>
          )}

          {/* Running State Animation */}
          {isRefreshingSignals && (
            <div className="p-8 text-center bg-slate-50 rounded-2xl border border-slate-200 space-y-4 animate-fade-in">
              <div className="relative w-16 h-16 mx-auto flex items-center justify-center">
                <div className="absolute inset-0 rounded-full border-4 border-blue-500/20 border-t-blue-600 animate-spin" />
                <Lucide.Globe className="w-6 h-6 text-[#2563FF] animate-pulse" />
              </div>
              <div className="space-y-1">
                <h4 className="text-sm font-bold text-[#091540]">
                  Searching Live Web &amp; Updating Account Signals
                </h4>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  Querying Gemini with Google Search grounding for recent corporate expansions, HR/wellness initiatives, and hiring updates.
                </p>
              </div>
            </div>
          )}

          {/* Completed State */}
          {lastSignalsRefreshSummary && !isRefreshingSignals && (
            <div className="space-y-5 animate-fade-in">

              <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl flex items-center gap-3 text-emerald-900">
                <div className="p-1.5 bg-emerald-500 text-white rounded-lg shrink-0">
                  <Lucide.Check className="w-4 h-4 stroke-[3]" />
                </div>
                <div>
                  <span className="text-xs font-bold block">
                    Live Signals Updated Successfully
                  </span>
                  <span className="text-[11px] text-emerald-700">
                    Found {lastSignalsRefreshSummary.totalNewSignalsCount} live signal(s) across {lastSignalsRefreshSummary.refreshedCount} account(s) and saved to the account Research → Buying Signals tab.
                  </span>
                </div>
              </div>

              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] uppercase font-bold tracking-wider text-gray-500">
                    Updated Accounts ({lastSignalsRefreshSummary.results.length})
                  </span>
                  <span className="text-[10px] text-slate-400 font-mono">
                    Updated: {new Date(lastSignalsRefreshSummary.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>

                <div className="space-y-3.5">
                  {lastSignalsRefreshSummary.results.map((result) => (
                    <div
                      key={result.accountId}
                      className="p-4.5 bg-white border border-slate-200 rounded-xl hover:border-slate-300 transition-all shadow-2xs space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2.5">
                        <div className="flex items-center gap-2">
                          <Lucide.Building2 className="w-4 h-4 text-[#091540]" />
                          <span className="font-bold text-sm text-[#091540]">{result.accountName}</span>
                          <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-100">
                            Score: {result.newScore} ({result.scoreDelta >= 0 ? `+${result.scoreDelta}` : result.scoreDelta})
                          </span>
                        </div>

                        <button
                          type="button"
                          onClick={() => handleNavigateToAccount(result.accountId)}
                          className="text-[11px] font-bold text-[#2563FF] hover:text-blue-800 flex items-center gap-1 cursor-pointer"
                        >
                          <span>View Account Signals</span>
                          <Lucide.ArrowUpRight className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      {result.summary && (
                        <p className="text-xs text-slate-600 leading-relaxed">{result.summary}</p>
                      )}

                      <div className="space-y-2 pt-1">
                        {result.newSignals.map((signal, sIdx) => (
                          <div
                            key={sIdx}
                            className="p-3 bg-slate-50/70 border border-slate-200/80 rounded-lg space-y-1.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5">
                                <Lucide.Zap className="w-3.5 h-3.5 text-amber-500 fill-amber-500 shrink-0" />
                                <span className="font-bold text-xs text-slate-900 leading-snug">
                                  {signal.signal}
                                </span>
                              </div>
                              <span className={`text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded shrink-0 font-mono ${
                                signal.urgency === 'Immediate'
                                  ? 'bg-rose-100 text-rose-800 border border-rose-200'
                                  : signal.urgency === 'High'
                                  ? 'bg-amber-100 text-amber-800 border border-amber-200'
                                  : 'bg-blue-100 text-blue-800 border border-blue-200'
                              }`}>
                                {signal.urgency}
                              </span>
                            </div>

                            <div className="text-[11px] text-slate-600 pl-5">
                              <span className="font-semibold text-slate-700">Indus Health Plus Angle: </span>
                              {signal.businessImpact}
                            </div>

                            {signal.evidence && signal.evidence.length > 0 && (
                              <div className="text-[10px] pl-5 flex flex-wrap items-center gap-2 font-mono">
                                <span className="text-slate-400">Sources ({signal.confidence}%):</span>
                                {signal.evidence.map((e, eIdx) => {
                                  const { href, label } = getSourceHref(e.source, result.accountName);
                                  return (
                                    <a
                                      key={eIdx}
                                      href={href}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center gap-1 text-[#2563FF] hover:underline"
                                    >
                                      <span>{label}</span>
                                      <Lucide.ExternalLink className="w-2.5 h-2.5" />
                                    </a>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="pt-2 flex justify-end gap-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => clearSignalsRefreshSummary()}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-1.5"
                >
                  <Lucide.RefreshCw className="w-3.5 h-3.5" />
                  <span>Refresh Another Account</span>
                </button>
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-5 py-2 bg-[#091540] hover:bg-[#152a6d] text-white text-xs font-bold rounded-xl transition-all cursor-pointer"
                >
                  Done
                </button>
              </div>

            </div>
          )}

        </div>

      </div>
    </div>
  );
};
