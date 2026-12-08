/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import { useApp } from '../context/AppContext';
import * as Lucide from 'lucide-react';

export const CommunicationScreen: React.FC = () => {
  const { accounts, navigate, orchestratedResearches } = useApp();

  // Completed accounts list
  const completedAccounts = accounts.filter(a => a.researchStatus === 'Completed');

  // States
  const [selectedAccId, setSelectedAccId] = useState(completedAccounts[0]?.id || '');
  const [activeTab, setActiveTab] = useState<'email' | 'linkedin' | 'workshop' | 'discovery'>('email');
  const [copied, setCopied] = useState(false);

  const selectedAccount = accounts.find(a => a.id === selectedAccId);

  // Fallback if user selects or has no completed accounts
  const handleSelectChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    setSelectedAccId(e.target.value);
  };

  // Personalized content compiler for Corporate Preventive Healthcare & Wellness
  const getPersonalizedContent = () => {
    if (!selectedAccount) return { subject: '', body: '' };

    const name = selectedAccount.name;
    const owner = selectedAccount.owner?.trim() ? selectedAccount.owner.split('(')[0].trim() : 'Corporate Wellness Team';
    const sector = selectedAccount.industry;
    const orch = orchestratedResearches[selectedAccount.id]?.data;
    const headcount = orch?.headcountDistribution?.totalEmployees || orch?.company?.employees || 'your workforce';
    const primaryHRContact = orch?.hrOrgStructure?.keyContacts?.[0];
    const contactGreeting = primaryHRContact?.name && primaryHRContact.name !== 'Unknown'
      ? primaryHRContact.name
      : 'HR & Employee Wellbeing Leader';

    const wellnessGoal = orch?.employeeEngagement?.summary
      ? 'strengthening preventive healthcare and employee wellbeing outcomes'
      : 'scaling structured preventive health check-ups and workforce wellness';
    const keyChallenge = orch?.preEmploymentChecks?.required && orch.preEmploymentChecks.required !== 'Unknown'
      ? 'streamlining pre-employment medical clearances and multi-location annual health check-ups'
      : 'maximizing employee participation in annual preventive screenings and onsite wellness camps';
    const recommendedPackage = 'Comprehensive Corporate Preventive Health & Onsite Camp Suite';

    switch (activeTab) {
      case 'email':
        return {
          subject: `Preventive Healthcare & Employee Wellness Partnership for ${name}`,
          body: `Dear ${contactGreeting},

I reviewed ${name}'s workforce footprint (${headcount}) in the ${sector} sector and your ongoing focus on ${wellnessGoal}.

At Indus Health Plus, we partner with leading enterprises across India and APAC to deliver end-to-end corporate preventive healthcare—covering Pre-Employment Health Checks, Annual Health Check-Ups, Onsite Diagnostic & Vaccination Camps, and Digital Health Risk Assessments (HRA).

Specifically for ${name}, we see an opportunity to support your HR & C&B teams through our ${recommendedPackage}, helping solve bottlenecks around ${keyChallenge} while providing a unified pan-India diagnostic network.

Would you be open to a brief 15-minute introductory call next Tuesday at 11:00 AM IST to share how we structure corporate wellness programs for peer organizations?

Warm regards,

${owner}
Indus Health Plus — Corporate Health & Wellness`
        };

      case 'linkedin':
        return {
          subject: 'LinkedIn Message',
          body: `Hi ${contactGreeting},

Great following ${name}'s people and workplace initiatives across ${sector}.

At Indus Health Plus, we help HR and Benefits leaders streamline multi-city Pre-Employment Medicals, Annual Health Check-Ups, and Onsite Wellness Camps—improving turnaround times and boosting employee health participation.

I would love to share a quick corporate wellness benchmark tailored for ${name} if you're open to connecting.

Best regards,
${owner}`
        };

      case 'workshop':
        return {
          subject: 'Corporate Health & Wellness Alignment Agenda',
          body: `# Corporate Preventive Healthcare & Wellness Alignment Session
## Client: ${name} (${headcount})

### Objective:
Align HR Leadership, Compensation & Benefits, and Medical/EHS teams on preventive health check-up coverage, pre-employment SLA optimization, and onsite wellness camp rollout.

### Agenda:
1. **00:00 - 00:10 | Welcome & Workforce Health Context**
   - Review ${name}'s multi-location employee footprint and current wellness priorities in ${sector}.
2. **00:10 - 00:25 | Pre-Employment & Annual Check-Up Audit**
   - Benchmarking diagnostic turnaround times, test panels, and employee redemption rates.
3. **00:25 - 00:45 | Onsite Health Camps & Engagement Roadmap**
   - Designing quarterly onsite blood, dental, eye, and vaccination drives alongside digital HRA engagement.
4. **00:45 - 01:00 | Package Structuring & Next Steps**
   - Reviewing tiered Indus Health Plus corporate packages, per-employee budget fit, and pilot branch selection.`
        };

      case 'discovery':
        return {
          subject: 'HR & Corporate Wellness Discovery Script',
          body: `## HR & Wellness Discovery Script for ${name}

### Opening Framing (5 mins)
- Acknowledge ${name}'s workforce scale (${headcount}) and employee engagement focus.
- State goal: "We want to understand how your HR and Benefits teams currently manage preventive health check-ups and onsite wellness across offices."

### Core Discovery Questions (20 mins)
1. **Headcount & Locations**: "How is your workforce distributed across corporate offices, branches, and plants, and how are health benefits standardized across locations?"
2. **Pre-Employment Screening**: "What is your current process and turnaround time for pre-employment fit-to-work medical checks during onboarding?"
3. **Annual Health Check-Ups**: "When is your annual health check-up cycle/renewal window, and what participation rate are you seeing with your current diagnostic partner?"
4. **Onsite Health Camps**: "Do you currently run onsite health camps (eye, dental, blood, vaccination) or doctor-on-site programs at your campuses?"
5. **Wellness Budget & Outcomes**: "What are your key KPIs for employee wellness spend—reducing absenteeism, early risk detection, or higher benefit utilization?"

### Solution Alignment (10 mins)
- Map responses to Indus Health Plus's ${recommendedPackage} and propose a single-location pilot or annual camp calendar.`
        };
    }
  };

  const compiled = getPersonalizedContent();

  return (
    <div id="comms-workbench-page" className="space-y-6 animate-fade-in">
      {/* Page Header */}
      <div className="border-b border-gray-100 pb-5">
        <h1 className="text-2xl font-bold tracking-tight text-[#091540] sm:text-3xl">Corporate Wellness Outreach Workbench</h1>
        <p className="mt-1.5 text-sm text-gray-500">
          Synthesize personalized HR &amp; wellness outreach emails, LinkedIn frames, and discovery agendas tailored to target company workforce profiles.
        </p>
      </div>

      {completedAccounts.length === 0 ? (
        <div className="text-center py-16 bg-white border border-gray-100 rounded-2xl flex flex-col items-center justify-center">
          <Lucide.MailOpen className="w-12 h-12 text-slate-300 mb-3" />
          <h3 className="text-base font-bold text-gray-900">Personalization Engines Inactive</h3>
          <p className="text-xs text-gray-400 mt-1 mb-5 max-w-sm">
            Reps must complete research on at least one target account to compile customized outbound collateral.
          </p>
          <button
            onClick={() => navigate('research')}
            className="px-4 py-2 text-xs font-semibold text-white bg-[#091540] hover:bg-[#15276e] rounded-lg shadow-sm cursor-pointer"
          >
            Go to Research Control Center
          </button>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Target Selector Bar */}
          <div className="p-4 bg-white border border-gray-100 rounded-xl shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <span className="text-xs font-bold text-[#091540] uppercase tracking-wider text-[11px]">Select Target Company:</span>
              <select
                value={selectedAccId}
                onChange={handleSelectChange}
                className="px-3 py-1.5 text-xs font-bold border border-gray-200 rounded-lg bg-gray-50/50 focus:bg-white focus:ring-1 focus:ring-blue-500 outline-hidden text-[#091540]"
              >
                {completedAccounts.map(a => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
            </div>

            <div className="text-xs text-gray-400 font-medium">
              Priority: <span className="font-bold text-rose-600">{selectedAccount?.priority}</span> • suitability Index: <span className="font-bold text-[#091540]">{selectedAccount?.opportunityScore}%</span>
            </div>
          </div>

          {/* Interactive Work Console */}
          <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
            {/* Category Sidebar */}
            <div className="lg:col-span-1 space-y-2">
              {[
                { id: 'email', label: 'HR & Wellness Cold Pitch', desc: 'Personalized corporate health email.', icon: 'MailOpen' },
                { id: 'linkedin', label: 'LinkedIn Short Frame', desc: 'Direct HR/C&B outreach note.', icon: 'Linkedin' },
                { id: 'workshop', label: 'Wellness Alignment Agenda', desc: '60-min corporate health review.', icon: 'Presentation' },
                { id: 'discovery', label: 'HR Discovery Script', desc: 'Health checkup & camp questions.', icon: 'HelpCircle' }
              ].map((tab) => {
                const Icon = Lucide[tab.icon as keyof typeof Lucide] as React.ComponentType<{ className?: string }>;
                const isCurrent = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    onClick={() => setActiveTab(tab.id as any)}
                    className={`w-full text-left p-3.5 rounded-xl border transition-all cursor-pointer flex items-start gap-3 ${isCurrent
                      ? 'border-[#091540] bg-[#091540] text-white shadow-xs'
                      : 'border-gray-100 bg-white hover:bg-slate-50 text-gray-500 hover:text-gray-900'
                      }`}
                  >
                    <div className={`p-2 rounded-lg ${isCurrent ? 'bg-white/10 text-white' : 'bg-blue-50 text-blue-600'}`}>
                      {Icon && <Icon className="w-4 h-4" />}
                    </div>
                    <div className="min-w-0">
                      <h4 className="text-xs font-bold">{tab.label}</h4>
                      <p className={`text-[9px] mt-0.5 font-medium line-clamp-1 ${isCurrent ? 'text-slate-300' : 'text-gray-400'}`}>
                        {tab.desc}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Compiled Preview Window */}
            <div className="lg:col-span-3">
              <div className="bg-white border border-gray-150 rounded-xl shadow-sm p-6 space-y-5">
                <div className="flex items-center justify-between border-b border-gray-50 pb-3 gap-4">
                  <div>
                    <span className="text-[9px] font-bold text-[#2563FF] bg-blue-50 border border-blue-100 px-2.5 py-0.5 rounded uppercase">
                      Personalized Output
                    </span>
                    <h3 className="text-xs font-black uppercase text-gray-400 tracking-wider mt-2.5">
                      {activeTab === 'email' && 'Cold Email Pitch'}
                      {activeTab === 'linkedin' && 'LinkedIn Message Outline'}
                      {activeTab === 'workshop' && 'Alignment Workshop Agenda'}
                      {activeTab === 'discovery' && 'Discovery Question Checklist'}
                    </h3>
                  </div>
                  <button
                    onClick={() => {
                      const text = activeTab === 'email' ? `Subject: ${compiled.subject}\n\n${compiled.body}` : compiled.body;
                      navigator.clipboard?.writeText(text);
                      setCopied(true);
                      setTimeout(() => setCopied(false), 2000);
                    }}
                    className="px-3.5 py-2 text-xs font-semibold text-gray-600 hover:text-[#091540] border border-gray-200 rounded-lg hover:bg-slate-50 transition-colors flex items-center gap-1.5 cursor-pointer shadow-xs"
                  >
                    {copied ? <Lucide.Check className="w-3.5 h-3.5 text-emerald-600" /> : <Lucide.Copy className="w-3.5 h-3.5" />}
                    {copied ? 'Copied!' : 'Copy Template'}
                  </button>
                </div>

                {/* Email Subject block if applicable */}
                {activeTab === 'email' && (
                  <div className="p-3 bg-slate-50 border border-slate-100 rounded-lg flex gap-2 text-xs text-gray-500">
                    <span className="font-bold text-gray-400">Subject:</span>
                    <span className="font-semibold text-gray-800">{compiled.subject}</span>
                  </div>
                )}

                {/* Main preformatted code/text */}
                <div className="p-5 bg-slate-50 border border-slate-100 rounded-xl max-h-[420px] overflow-y-auto">
                  <pre className="text-xs font-mono font-medium text-gray-700 whitespace-pre-wrap leading-relaxed">
                    {compiled.body}
                  </pre>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
