/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express from "express";
import fs from "fs";
import path from "path";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";
import { connectMongo } from "./src/db/mongo.ts";
import {
  UserModel,
  AllowedUserModel,
  AccountModel,
  StakeholderModel,
  OpportunityModel,
  DocumentModel,
  TemplateModel,
  ActivityModel,
  SettingModel,
  NotificationModel,
  CustomResearchModel,
  OrchestratedResearchModel,
  EvidenceModel,
} from "./src/db/models.ts";
import {
  INITIAL_ACCOUNTS,
  INITIAL_STAKEHOLDERS,
  MOCK_OPPORTUNITIES,
  MOCK_DOCUMENTS,
  INITIAL_TEMPLATES,
  INITIAL_ACTIVITIES,
  MOCK_RESEARCH_TEMPLATES,
  INITIAL_EVIDENCE,
} from "./src/data.ts";
import { INITIAL_ORCHESTRATED_RESEARCH } from "./src/orchestratedData.ts";
import mongoose from "mongoose";
import { requireAuth, AuthRequest } from "./src/middleware/auth.ts";
import { hashPassword, verifyPassword, signAuthToken, isAdminRole } from "./src/lib/authCrypto.ts";
import { deriveOwnerEmail } from "./src/lib/signalsEngine.ts";
import { getEmailConfigSummary } from "./src/lib/emailService.ts";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "127.0.0.1";

// Trust Nginx reverse proxy headers & harden Express defaults
app.set("trust proxy", 1);
app.disable("x-powered-by");

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ extended: true, limit: "15mb" }));

const UPLOAD_DIR = path.join(process.cwd(), "folder");
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

// Lightweight health check for PM2 / Nginx / local verification (no secrets exposed)
app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    uptime: Math.floor(process.uptime()),
    mongodb: mongoose.connection.readyState === 1 ? "connected" : "disconnected",
    env: process.env.NODE_ENV || "development",
  });
});

// Helper function to execute Gemini API calls with retries and robust fallback models
async function generateContentWithRetryAndFallback(
  ai: any,
  params: {
    model: string;
    contents: any;
    config?: any;
  },
  maxRetries = 3
): Promise<any> {
  const modelsToTry = [
    params.model,
    "gemini-3.1-flash-lite", // Extremely reliable, fast fallback model
    "gemini-3.5-flash",      // Flash fallback
  ];

  // Remove duplicates, keep order
  const uniqueModels = Array.from(new Set(modelsToTry.filter(Boolean)));

  let lastError: any = null;

  for (const currentModel of uniqueModels) {
    let delay = 1000; // Exponential backoff starts at 1 second
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        console.log(`[Gemini API] Attempt ${attempt}/${maxRetries} using model: ${currentModel}`);
        const response = await ai.models.generateContent({
          model: currentModel,
          contents: params.contents,
          config: params.config,
        });
        console.log(`[Gemini API] Success using model: ${currentModel} on attempt ${attempt}`);
        return response;
      } catch (error: any) {
        lastError = error;
        const errorMessage = error?.message || String(error);
        const isUnavailable = errorMessage.includes("503") ||
          errorMessage.toLowerCase().includes("unavailable") ||
          errorMessage.toLowerCase().includes("high demand") ||
          errorMessage.toLowerCase().includes("rate limit") ||
          errorMessage.toLowerCase().includes("429");

        console.error(`[Gemini API Error] Model ${currentModel} attempt ${attempt} failed: ${errorMessage}`);

        if (isUnavailable && attempt < maxRetries) {
          console.log(`[Gemini API] Retrying in ${delay}ms...`);
          await new Promise((resolve) => setTimeout(resolve, delay));
          delay *= 2; // exponential backoff
        } else {
          // Break inner loop and try the next fallback model if it's not a temporary 503/429
          break;
        }
      }
    }
  }

  throw lastError || new Error("Failed to generate content after trying fallback models.");
}

function extractGroundingSources(response: any): Array<{ title: string; url: string }> {
  const chunks = response?.candidates?.[0]?.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks)) return [];
  const seen = new Set<string>();
  const sources: Array<{ title: string; url: string }> = [];
  for (const chunk of chunks) {
    const url = chunk?.web?.uri;
    const title = chunk?.web?.title || url;
    if (url && !seen.has(url)) {
      seen.add(url);
      sources.push({ title, url });
    }
  }
  return sources;
}

async function generateGroundedStructuredContent(
  ai: any,
  params: {
    model: string;
    prompt: string;
    systemInstruction: string;
    responseSchema: any;
  }
): Promise<{ parsedData: any; groundingSources: Array<{ title: string; url: string }> }> {
  // Attempt 1: Single-pass Google Search Grounding + Structured JSON Schema
  try {
    const response = await generateContentWithRetryAndFallback(ai, {
      model: params.model,
      contents: params.prompt,
      config: {
        systemInstruction: params.systemInstruction,
        tools: [{ googleSearch: {} }],
        responseMimeType: "application/json",
        responseSchema: params.responseSchema,
        temperature: 0.2,
      },
    });
    const text = response?.text;
    if (text) {
      return {
        parsedData: JSON.parse(text.trim()),
        groundingSources: extractGroundingSources(response),
      };
    }
  } catch (singlePassErr: any) {
    console.warn(
      "[Gemini Grounding] Single-pass Search + Schema failed, falling back to 2-pass grounded extraction:",
      singlePassErr?.message || singlePassErr
    );
  }

  // Attempt 2 (Resilient Fallback): Pass 1 = Live Google Search, Pass 2 = Strict JSON Extraction
  const searchPrompt = `${params.prompt}

Use live Google Search to gather up-to-date, verified public facts, numbers, CSR/ESG disclosures, Glassdoor/careers health benefits, and HR leadership names. Summarize all verified facts clearly with numbers and sources.`;

  const searchResponse = await generateContentWithRetryAndFallback(ai, {
    model: params.model,
    contents: searchPrompt,
    config: {
      systemInstruction: "You are a factual corporate research analyst with live Google Search access. Gather accurate, real-time public facts without inventing data.",
      tools: [{ googleSearch: {} }],
      temperature: 0.1,
    },
  });

  const groundedNotes = searchResponse?.text || "";
  const groundingSources = extractGroundingSources(searchResponse);

  const extractionPrompt = `Using ONLY the verified real-time research notes below (and without fabricating missing private figures), populate the requested JSON schema.

VERIFIED LIVE RESEARCH NOTES:
${groundedNotes}

ORIGINAL TARGET CONTEXT:
${params.prompt}`;

  const structuredResponse = await generateContentWithRetryAndFallback(ai, {
    model: params.model,
    contents: extractionPrompt,
    config: {
      systemInstruction: params.systemInstruction,
      responseMimeType: "application/json",
      responseSchema: params.responseSchema,
      temperature: 0.1,
    },
  });

  const structuredText = structuredResponse?.text;
  if (!structuredText) {
    throw new Error("No response content generated from Gemini.");
  }

  return {
    parsedData: JSON.parse(structuredText.trim()),
    groundingSources,
  };
}

function formatINR(amount: number): string {
  if (!amount || amount <= 0) return "Undisclosed";
  if (amount >= 10000000) {
    return `₹${(amount / 10000000).toFixed(2)} Cr`;
  }
  if (amount >= 100000) {
    return `₹${(amount / 100000).toFixed(2)} Lakhs`;
  }
  return `₹${amount.toLocaleString("en-IN")}`;
}

function applyWellnessBudgetHeuristic(parsedData: any, industry?: string) {
  const wb = parsedData?.wellnessBudget || {};
  const disclosed = String(wb.disclosedBudget || "").trim();
  const isUndisclosed =
    !disclosed ||
    /undisclosed|unknown|no data|not disclosed|n\/a|none/i.test(disclosed);

  let numericHeadcount = Number(parsedData?.headcountDistribution?.numericTotal || 0);
  if (!numericHeadcount || isNaN(numericHeadcount)) {
    const empStr = String(
      parsedData?.headcountDistribution?.totalEmployees ||
      parsedData?.company?.employees ||
      ""
    ).replace(/,/g, "");
    const match = empStr.match(/\d+/);
    if (match) numericHeadcount = parseInt(match[0], 10);
  }

  const ind = String(industry || "").toLowerCase();
  const isHighTier = /tech|it|software|bank|finan|bfsi|pharma|health|consult|telecom/.test(ind);
  const lowRate = isHighTier ? 2500 : 1500;
  const highRate = isHighTier ? 4000 : 2500;
  const midRate = Math.round((lowRate + highRate) / 2);

  if (isUndisclosed && numericHeadcount > 0) {
    const lowTotal = numericHeadcount * lowRate;
    const highTotal = numericHeadcount * highRate;
    parsedData.wellnessBudget = {
      disclosedBudget: "Undisclosed (Private Corporate Allocation)",
      sourceType: "AI Benchmark Estimate",
      numericHeadcountUsed: numericHeadcount,
      benchmarkRatePerEmployeeINR: midRate,
      estimatedTotalAnnualSpendINR: `${formatINR(lowTotal)} – ${formatINR(highTotal)} / year`,
      estimationRationale: `Calculated using verified headcount (${numericHeadcount.toLocaleString("en-IN")}) × industry wellness benchmark (₹${lowRate.toLocaleString("en-IN")}–₹${highRate.toLocaleString("en-IN")}/employee/yr for ${industry || "Enterprise"}).`,
    };
  } else {
    parsedData.wellnessBudget = {
      disclosedBudget: disclosed || "Undisclosed",
      sourceType: isUndisclosed ? "AI Benchmark Estimate" : "Disclosed in Report",
      numericHeadcountUsed: numericHeadcount || 0,
      benchmarkRatePerEmployeeINR: wb.benchmarkRatePerEmployeeINR || midRate,
      estimatedTotalAnnualSpendINR: wb.estimatedTotalAnnualSpendINR || (numericHeadcount > 0 ? `${formatINR(numericHeadcount * lowRate)} – ${formatINR(numericHeadcount * highRate)} / year` : "Insufficient headcount data"),
      estimationRationale: wb.estimationRationale || (isUndisclosed ? "Insufficient public headcount or budget disclosures." : "Extracted from public CSR/ESG or annual report disclosures."),
    };
  }
}

// API: Research Orchestrator Endpoint
app.post("/api/research", requireAuth, async (req: AuthRequest, res) => {
  const { accountName, website, industry, apiKey, model } = req.body;

  // Centralized Gemini API key: identical and immutable for all existing and new users
  const activeKey = process.env.GEMINI_API_KEY || (apiKey && apiKey !== 'SERVER_MANAGED_KEY' ? apiKey : undefined);
  const activeModel = model || "gemini-3.5-flash";

  if (!activeKey) {
    return res.status(500).json({
      error: "Google Gemini API key is missing on the server. Please ensure GEMINI_API_KEY is configured in your project secrets.",
      isConfigError: true
    });
  }

  try {
    const ai = new GoogleGenAI({
      apiKey: activeKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        }
      }
    });

    const prompt = `Perform a real-time, enterprise-grade corporate research sweep for Indus Health Plus (Corporate Preventive Healthcare & Wellness Solutions) targeting:
Company Name: ${accountName}
Website/Domain: ${website || "Not provided"}
Primary Industry: ${industry || "Corporate Enterprise"}

Using live web search results (Annual Reports, CSR/ESG filings, Careers pages, Glassdoor employee benefits, LinkedIn, and corporate news), extract BOTH general enterprise intelligence AND the 7 specific Corporate Health & HR insights below:
1. Exact employee count (total headcount + location-wise, branch-wise, and office-wise breakdown).
2. Employee engagement initiatives and wellness programs (EAP, mental health, fitness/gym tie-ups, preventive care apps).
3. Pre-employment health check processes (mandatory medical tests, fit-to-work onboarding protocols).
4. Annual health check-up program details (cadence, eligibility, diagnostic partners if disclosed, package scope).
5. Onsite health camp / check-up activities (blood donation drives, vaccination camps, eye/dental camps, doctor-on-site).
6. Budget allocated for employee wellness and engagement initiatives (from CSR/ESG disclosures if public, otherwise mark "Undisclosed").
7. HR organization details (key HR contacts such as CHRO, Head of HR, Compensation & Benefits lead, Chief Medical Officer, Employee Wellbeing lead, and team structure).

CRITICAL RULE FOR DATA INTEGRITY: If you cannot find verified, reliable public information about a specific field or company, do NOT hallucinate or invent fake figures, fake diagnostic partners, or fake budgets. Use "Unknown" / "Undisclosed" / "No verified public data found" as appropriate.`;

    const responseSchema = {
      type: Type.OBJECT,
      properties: {
        scoringFactors: {
          type: Type.OBJECT,
          properties: {
            technologyFit: { type: Type.INTEGER, description: "A score from 50 to 100 assessing how well their technology stack fits Indus Health Plus's services." },
            businessTransformation: { type: Type.INTEGER, description: "Score 50-100 indicating transformation opportunities." },
            cloudAdoption: { type: Type.INTEGER, description: "Score 50-100 of cloud progress." },
            aiInvestments: { type: Type.INTEGER, description: "Score 50-100 of AI interest/initiatives." },
            hiringTrends: { type: Type.INTEGER, description: "Score 50-100 of hiring health in tech areas." },
            dataModernization: { type: Type.INTEGER, description: "Score 50-100 of database modernization potential." },
            buyingSignals: { type: Type.INTEGER, description: "Score 50-100 of active buying signals." },
            recentNews: { type: Type.INTEGER, description: "Score 50-100 of positive news trigger events." },
            financialGrowth: { type: Type.INTEGER, description: "Score 50-100 of financial capacity." },
            leadershipDirection: { type: Type.INTEGER, description: "Score 50-100 of alignment with modern tech leadership." }
          },
          required: [
            "technologyFit", "businessTransformation", "cloudAdoption", "aiInvestments",
            "hiringTrends", "dataModernization", "buyingSignals", "recentNews",
            "financialGrowth", "leadershipDirection"
          ]
        },
        company: {
          type: Type.OBJECT,
          properties: {
            legalName: { type: Type.STRING },
            founded: { type: Type.STRING },
            employees: { type: Type.STRING },
            headquarters: { type: Type.STRING },
            description: { type: Type.STRING, description: "Detailed multi-sentence summary description of the firm." },
            sectors: { type: Type.ARRAY, items: { type: Type.STRING } },
            competitors: { type: Type.ARRAY, items: { type: Type.STRING } }
          },
          required: ["legalName", "founded", "employees", "headquarters", "description", "sectors", "competitors"]
        },
        business: {
          type: Type.OBJECT,
          properties: {
            marketPosition: { type: Type.STRING },
            swot: {
              type: Type.OBJECT,
              properties: {
                strengths: { type: Type.ARRAY, items: { type: Type.STRING } },
                weaknesses: { type: Type.ARRAY, items: { type: Type.STRING } },
                opportunities: { type: Type.ARRAY, items: { type: Type.STRING } },
                threats: { type: Type.ARRAY, items: { type: Type.STRING } }
              },
              required: ["strengths", "weaknesses", "opportunities", "threats"]
            },
            keyOfferings: { type: Type.ARRAY, items: { type: Type.STRING } }
          },
          required: ["marketPosition", "swot", "keyOfferings"]
        },
        technology: {
          type: Type.OBJECT,
          properties: {
            summary: { type: Type.STRING },
            findings: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  technology: { type: Type.STRING },
                  category: { type: Type.STRING, description: "Must be one of: Cloud, Data Platform, Analytics, AI, ERP, CRM, BI, Integration" },
                  confidence: { type: Type.INTEGER, description: "0 to 100 confidence level of this tech use." },
                  businessImpact: { type: Type.STRING, description: "Business implications for the enterprise." },
                  evidence: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        source: { type: Type.STRING },
                        credibility: { type: Type.STRING, description: "High, Medium, or Low" }
                      },
                      required: ["source", "credibility"]
                    }
                  }
                },
                required: ["technology", "category", "confidence", "businessImpact", "evidence"]
              }
            }
          },
          required: ["summary", "findings"]
        },
        news: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              date: { type: Type.STRING, description: "YYYY-MM-DD" },
              source: { type: Type.STRING },
              sentiment: { type: Type.STRING, description: "Positive, Neutral, or Negative" },
              impact: { type: Type.STRING }
            },
            required: ["title", "date", "source", "sentiment", "impact"]
          }
        },
        hiring: {
          type: Type.OBJECT,
          properties: {
            openRoleCount: { type: Type.INTEGER },
            focusAreas: { type: Type.ARRAY, items: { type: Type.STRING } },
            skillsInDemand: { type: Type.ARRAY, items: { type: Type.STRING } },
            trends: { type: Type.ARRAY, items: { type: Type.STRING } },
            evidence: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  source: { type: Type.STRING },
                  credibility: { type: Type.STRING }
                },
                required: ["source", "credibility"]
              }
            }
          },
          required: ["openRoleCount", "focusAreas", "skillsInDemand", "trends", "evidence"]
        },
        financial: {
          type: Type.OBJECT,
          properties: {
            fiscalYear: { type: Type.STRING },
            revenue: { type: Type.STRING },
            netIncome: { type: Type.STRING },
            growthRate: { type: Type.STRING },
            rdSpend: { type: Type.STRING },
            digitalBudgetEst: { type: Type.STRING },
            metrics: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  metric: { type: Type.STRING },
                  value: { type: Type.STRING },
                  trend: { type: Type.STRING, description: "Up, Down, or Flat" }
                },
                required: ["metric", "value", "trend"]
              }
            }
          },
          required: ["fiscalYear", "revenue", "netIncome", "growthRate", "rdSpend", "digitalBudgetEst", "metrics"]
        },
        strategic: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              priority: { type: Type.STRING },
              timeline: { type: Type.STRING },
              impactLevel: { type: Type.STRING, description: "High, Medium, or Low" },
              details: { type: Type.STRING },
              evidence: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    source: { type: Type.STRING },
                    credibility: { type: Type.STRING }
                  },
                  required: ["source", "credibility"]
                }
              }
            },
            required: ["priority", "timeline", "impactLevel", "details", "evidence"]
          }
        },
        signals: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              signal: { type: Type.STRING },
              urgency: { type: Type.STRING, description: "Immediate, High, Medium, or Low" },
              confidence: { type: Type.INTEGER },
              businessImpact: { type: Type.STRING },
              evidence: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    source: { type: Type.STRING },
                    credibility: { type: Type.STRING }
                  },
                  required: ["source", "credibility"]
                }
              }
            },
            required: ["signal", "urgency", "confidence", "businessImpact", "evidence"]
          }
        },
        maturity: {
          type: Type.OBJECT,
          properties: {
            scores: {
              type: Type.OBJECT,
              properties: {
                cloud: { type: Type.INTEGER },
                ai: { type: Type.INTEGER },
                dataPlatform: { type: Type.INTEGER },
                security: { type: Type.INTEGER },
                devops: { type: Type.INTEGER }
              },
              required: ["cloud", "ai", "dataPlatform", "security", "devops"]
            },
            overall: { type: Type.INTEGER },
            assessment: { type: Type.STRING }
          },
          required: ["scores", "overall", "assessment"]
        },
        opportunities: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              opportunity: { type: Type.STRING },
              confidence: { type: Type.INTEGER },
              priority: { type: Type.STRING, description: "High, Medium, or Low" },
              recommendedOffering: { type: Type.STRING },
              estimatedBusinessValue: { type: Type.STRING },
              suggestedWorkshop: { type: Type.STRING },
              suggestedAccelerator: { type: Type.STRING },
              suggestedDiscoveryQuestions: { type: Type.ARRAY, items: { type: Type.STRING } }
            },
            required: [
              "opportunity", "confidence", "priority", "recommendedOffering",
              "estimatedBusinessValue", "suggestedWorkshop", "suggestedAccelerator",
              "suggestedDiscoveryQuestions"
            ]
          }
        },
        executive: {
          type: Type.OBJECT,
          properties: {
            businessSummary: { type: Type.STRING },
            technologySummary: { type: Type.STRING },
            currentInitiatives: { type: Type.ARRAY, items: { type: Type.STRING } },
            keyRisks: { type: Type.ARRAY, items: { type: Type.STRING } },
            keyOpportunities: { type: Type.ARRAY, items: { type: Type.STRING } },
            recommendedStrategy: { type: Type.STRING },
            recommendedIndusServices: { type: Type.ARRAY, items: { type: Type.STRING } },
            overallConfidence: { type: Type.INTEGER }
          },
          required: [
            "businessSummary", "technologySummary", "currentInitiatives", "keyRisks",
            "keyOpportunities", "recommendedStrategy", "recommendedIndusServices", "overallConfidence"
          ]
        },
        headcountDistribution: {
          type: Type.OBJECT,
          properties: {
            totalEmployees: { type: Type.STRING, description: "Formatted total headcount e.g. '323,000' or 'Unknown'" },
            numericTotal: { type: Type.INTEGER, description: "Best numeric estimate of total employees (0 if unknown)" },
            asOfDate: { type: Type.STRING, description: "Reporting period or source date" },
            branchSummary: { type: Type.STRING, description: "Summary of office, branch, and plant footprint" },
            locations: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  location: { type: Type.STRING },
                  city: { type: Type.STRING },
                  country: { type: Type.STRING },
                  officeType: { type: Type.STRING, description: "Headquarters, Branch, Regional Office, Manufacturing Plant, or R&D Center" },
                  headcount: { type: Type.STRING },
                  notes: { type: Type.STRING }
                },
                required: ["location", "city", "country", "officeType", "headcount"]
              }
            }
          },
          required: ["totalEmployees", "numericTotal", "asOfDate", "branchSummary", "locations"]
        },
        employeeEngagement: {
          type: Type.OBJECT,
          properties: {
            summary: { type: Type.STRING },
            existingPlatformsOrPartners: { type: Type.ARRAY, items: { type: Type.STRING } },
            programs: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  name: { type: Type.STRING },
                  category: { type: Type.STRING, description: "Physical Wellness, Mental Health / EAP, Fitness / Gym, Preventive Care, or Engagement" },
                  description: { type: Type.STRING },
                  targetAudience: { type: Type.STRING }
                },
                required: ["name", "category", "description"]
              }
            }
          },
          required: ["summary", "existingPlatformsOrPartners", "programs"]
        },
        preEmploymentChecks: {
          type: Type.OBJECT,
          properties: {
            required: { type: Type.STRING, description: "Yes (All Roles), Role-Specific, No, or Unknown" },
            processSummary: { type: Type.STRING },
            mandatoryTests: { type: Type.ARRAY, items: { type: Type.STRING } },
            onboardingProtocol: { type: Type.STRING },
            evidenceSources: { type: Type.ARRAY, items: { type: Type.STRING } }
          },
          required: ["required", "processSummary", "mandatoryTests", "onboardingProtocol", "evidenceSources"]
        },
        annualHealthChecks: {
          type: Type.OBJECT,
          properties: {
            offered: { type: Type.STRING, description: "Yes, Executive Only, No, or Unknown" },
            cadence: { type: Type.STRING },
            eligibility: { type: Type.STRING },
            packageScope: { type: Type.ARRAY, items: { type: Type.STRING } },
            currentDiagnosticPartner: { type: Type.STRING },
            renewalWindow: { type: Type.STRING }
          },
          required: ["offered", "cadence", "eligibility", "packageScope", "currentDiagnosticPartner", "renewalWindow"]
        },
        onsiteHealthCamps: {
          type: Type.OBJECT,
          properties: {
            active: { type: Type.STRING, description: "Yes, No, or Unknown" },
            activities: { type: Type.ARRAY, items: { type: Type.STRING } },
            frequency: { type: Type.STRING },
            recentExamples: { type: Type.ARRAY, items: { type: Type.STRING } }
          },
          required: ["active", "activities", "frequency", "recentExamples"]
        },
        wellnessBudget: {
          type: Type.OBJECT,
          properties: {
            disclosedBudget: { type: Type.STRING, description: "Exact disclosed wellness/CSR budget or 'Undisclosed'" },
            sourceType: { type: Type.STRING, description: "Disclosed in Report or AI Benchmark Estimate" },
            numericHeadcountUsed: { type: Type.INTEGER },
            benchmarkRatePerEmployeeINR: { type: Type.INTEGER },
            estimatedTotalAnnualSpendINR: { type: Type.STRING },
            estimationRationale: { type: Type.STRING }
          },
          required: ["disclosedBudget", "sourceType", "numericHeadcountUsed", "benchmarkRatePerEmployeeINR", "estimatedTotalAnnualSpendINR", "estimationRationale"]
        },
        hrOrgStructure: {
          type: Type.OBJECT,
          properties: {
            teamSizeEstimate: { type: Type.STRING },
            structureSummary: { type: Type.STRING },
            keyContacts: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  name: { type: Type.STRING },
                  title: { type: Type.STRING },
                  roleCategory: { type: Type.STRING, description: "CHRO / Head of HR, Compensation & Benefits, Chief Medical Officer / EHS, Employee Wellbeing, or Talent Acquisition" },
                  decisionPower: { type: Type.STRING, description: "High, Medium, or Low" },
                  focusArea: { type: Type.STRING },
                  source: { type: Type.STRING }
                },
                required: ["name", "title", "roleCategory", "decisionPower", "focusArea"]
              }
            }
          },
          required: ["teamSizeEstimate", "structureSummary", "keyContacts"]
        }
      },
      required: [
        "scoringFactors", "company", "business", "technology", "news", "hiring",
        "financial", "strategic", "signals", "maturity", "opportunities", "executive",
        "headcountDistribution", "employeeEngagement", "preEmploymentChecks",
        "annualHealthChecks", "onsiteHealthCamps", "wellnessBudget", "hrOrgStructure"
      ]
    };

    const { parsedData, groundingSources } = await generateGroundedStructuredContent(ai, {
      model: activeModel,
      prompt,
      systemInstruction: "You are a professional, elite corporate healthcare intelligence analyst at Indus Health Plus. You synthesize live public web data into accurate, structured account intelligence without fabricating private facts. Never output markdown outside of the JSON schema.",
      responseSchema,
    });

    applyWellnessBudgetHeuristic(parsedData, industry);
    parsedData.groundingSources = groundingSources;

    return res.json(parsedData);

  } catch (error: any) {
    console.error("Gemini API server-side research error:", error);
    return res.status(500).json({
      error: error.message || "An unexpected error occurred during research synthesis.",
    });
  }
});

// API: Stakeholder Intelligence & ABM Analysis Endpoint
app.post("/api/stakeholder/research", requireAuth, async (req: AuthRequest, res) => {
  const { stakeholder, companyResearch, apiKey, model } = req.body;

  // Centralized Gemini API key: identical and immutable for all existing and new users
  const activeKey = process.env.GEMINI_API_KEY || (apiKey && apiKey !== 'SERVER_MANAGED_KEY' ? apiKey : undefined);
  const activeModel = model || "gemini-3.5-flash";

  if (!activeKey) {
    return res.status(500).json({
      error: "Google Gemini API key is missing on the server. Please ensure GEMINI_API_KEY is configured in your project secrets.",
      isConfigError: true
    });
  }

  try {
    const ai = new GoogleGenAI({
      apiKey: activeKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        }
      }
    });

    const prompt = `Perform an elite target stakeholder account-based marketing (ABM) intelligence profile generation.
    
STAKEHOLDER PROFILE METADATA:
- Name: ${stakeholder?.name || "Unknown"}
- Job Title: ${stakeholder?.title || "Unknown"}
- Department: ${stakeholder?.department || "Unknown"}
- LinkedIn Profile URL: ${stakeholder?.linkedIn || "Not provided"}
- Additional Notes: ${stakeholder?.notes || "Not provided"}

PARENT COMPANY INTELLIGENCE CONTEXT:
- Company Name: ${companyResearch?.companyName || "Unknown"}
- Company Description: ${companyResearch?.description || "Not provided"}
- Strategic Priorities: ${JSON.stringify(companyResearch?.strategicPriorities || [])}
- Technology Landscape: ${JSON.stringify(companyResearch?.techLandscape || [])}
- Challenges: ${JSON.stringify(companyResearch?.challenges || [])}
- Buying Signals: ${JSON.stringify(companyResearch?.buyingSignals || [])}

Analyze this stakeholder's likely role assessment, persona classification, KPIs, business challenges, technology interests, communication style, engagement strategy, solutions alignment, and write draft communications.

CRITICAL INSTRUCTION FOR ABSOLUTE ACCURACY (DO NOT INVENT FACTS):
If specific details (like location, email, or a technology) cannot be realistically determined, return "Unknown" or empty list as appropriate. Never hallucinate or fabricate facts that are not implied by their role or company profile. Keep confidence score realistic (e.g. low if very limited information).

Structure the output exactly according to the requested JSON format schema. Keep descriptions professional, sophisticated, and directly actionable.`;

    const responseSchema = {
      type: Type.OBJECT,
      properties: {
        basicInformation: {
          type: Type.OBJECT,
          properties: {
            name: { type: Type.STRING },
            title: { type: Type.STRING },
            department: { type: Type.STRING },
            location: { type: Type.STRING }
          },
          required: ["name", "title", "department", "location"]
        },
        roleAssessment: {
          type: Type.OBJECT,
          properties: {
            persona: { type: Type.STRING, description: "Must be one of: Executive Sponsor, Economic Buyer, Technical Buyer, Champion, Influencer, Gatekeeper, Decision Maker, End User, Unknown" },
            decisionAuthority: { type: Type.STRING, description: "High, Medium, Low, or Unknown" },
            technicalInfluence: { type: Type.STRING, description: "High, Medium, Low, or Unknown" },
            businessInfluence: { type: Type.STRING, description: "High, Medium, Low, or Unknown" }
          },
          required: ["persona", "decisionAuthority", "technicalInfluence", "businessInfluence"]
        },
        likelyKPIs: { type: Type.ARRAY, items: { type: Type.STRING } },
        businessChallenges: { type: Type.ARRAY, items: { type: Type.STRING } },
        technologyFocus: { type: Type.ARRAY, items: { type: Type.STRING } },
        likelyPriorities: { type: Type.ARRAY, items: { type: Type.STRING } },
        communicationStyle: { type: Type.STRING, description: "Must be one of: Executive, Business Focused, Technical, ROI Driven, Innovation Driven, Risk Focused, Operational, Unknown" },
        recommendedApproach: { type: Type.STRING },
        recommendedQuestions: { type: Type.ARRAY, items: { type: Type.STRING } },
        recommendedIndusSolutions: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              solution: { type: Type.STRING, description: "Name of the Indus Health Plus solution (e.g. Executive Health Checkups, Health Risk Assessment, Onsite Health Camps, Corporate Wellness, etc.)" },
              whyRelevant: { type: Type.STRING, description: "Specific context-aware reason for the recommendation" }
            },
            required: ["solution", "whyRelevant"]
          }
        },
        confidence: { type: Type.INTEGER },
        evidence: { type: Type.ARRAY, items: { type: Type.STRING } },
        influenceScore: { type: Type.INTEGER, description: "Calculated influence score from 0 to 100" },
        decisionPower: {
          type: Type.OBJECT,
          properties: {
            budgetAuthority: { type: Type.STRING, description: "Estimated budget authority: High, Medium, Low, or Unknown" },
            technicalAuthority: { type: Type.STRING, description: "Estimated technical authority: High, Medium, Low, or Unknown" },
            businessAuthority: { type: Type.STRING, description: "Estimated business authority: High, Medium, Low, or Unknown" },
            overallDecisionPower: { type: Type.STRING, description: "Estimated overall decision power: High, Medium, Low, or Unknown" }
          },
          required: ["budgetAuthority", "technicalAuthority", "businessAuthority", "overallDecisionPower"]
        },
        engagementStrategy: {
          type: Type.OBJECT,
          properties: {
            bestOpeningConversation: { type: Type.STRING },
            businessAngle: { type: Type.STRING },
            technologyAngle: { type: Type.STRING },
            recommendedWorkshop: { type: Type.STRING },
            relevantAccelerator: { type: Type.STRING },
            relevantCaseStudy: { type: Type.STRING },
            likelyObjections: { type: Type.ARRAY, items: { type: Type.STRING } },
            suggestedNextMeeting: { type: Type.STRING }
          },
          required: [
            "bestOpeningConversation", "businessAngle", "technologyAngle", "recommendedWorkshop",
            "relevantAccelerator", "relevantCaseStudy", "likelyObjections", "suggestedNextMeeting"
          ]
        },
        discoveryQuestions: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Must contain exactly 10 personalized discovery questions based on role and goals" },
        communicationPreview: {
          type: Type.OBJECT,
          properties: {
            executiveEmail: { type: Type.STRING, description: "A beautifully drafted, context-rich personalized executive outbound email draft" },
            linkedInConnectionRequest: { type: Type.STRING, description: "Personalized connection request note (max 300 chars)" },
            linkedInFollowUp: { type: Type.STRING, description: "Personalized LinkedIn follow up message draft" },
            workshopInvitation: { type: Type.STRING, description: "Customizable invitation text for a strategic session/workshop" },
            meetingAgenda: { type: Type.STRING, description: "Detailed 30-minute agenda items for a formal discussion" },
            discoveryCallAgenda: { type: Type.STRING, description: "Custom-tailored discovery discussion structure" }
          },
          required: ["executiveEmail", "linkedInConnectionRequest", "linkedInFollowUp", "workshopInvitation", "meetingAgenda", "discoveryCallAgenda"]
        }
      },
      required: [
        "basicInformation", "roleAssessment", "likelyKPIs", "businessChallenges", "technologyFocus",
        "likelyPriorities", "communicationStyle", "recommendedApproach", "recommendedQuestions",
        "recommendedIndusSolutions", "confidence", "evidence", "influenceScore", "decisionPower",
        "engagementStrategy", "discoveryQuestions", "communicationPreview"
      ]
    };

    const { parsedData, groundingSources } = await generateGroundedStructuredContent(ai, {
      model: activeModel,
      prompt,
      systemInstruction: "You are a professional, elite corporate wellness & HR intelligence analyst at Indus Health Plus. You write accurate, real-time grounded stakeholder analyses without fabricating facts. Never output markdown outside of the JSON schema.",
      responseSchema,
    });

    parsedData.groundingSources = groundingSources;
    return res.json(parsedData);

  } catch (error: any) {
    console.error("Gemini API server-side stakeholder research error:", error);
    return res.status(500).json({
      error: error.message || "An unexpected error occurred during stakeholder research synthesis.",
    });
  }
});

// Database Synchronization and CRUD Endpoints (Cloud SQL + Drizzle)

app.get("/api/sync", requireAuth, async (req: AuthRequest, res) => {
  try {
    const userId = req.dbUser.id;
    const userEmail = (req.user?.email || '').toLowerCase().trim();
    const userRole = req.dbUser.role || 'member';

    // Single unified DB visibility rule:
    // All accounts are visible to Indus Health Plus leadership and platform administrators.
    const isGlobalViewer =
      userEmail === 'shailesh.thakare@indushealthplus.com' ||
      userEmail === 'shashaank.d@indushealthplus.com' ||
      userEmail === 'balaji.hadole@indushealthplus.com' ||
      userEmail === 'samarth.patki@indushealthplus.com' ||
      userEmail === 'ecomm.indus@gmail.com' ||
      isAdminRole(userRole);

    // 1. Fetch all collections in parallel from MongoDB
    const [
      allAccounts,
      allStakeholders,
      allOpportunities,
      allDocuments,
      allActivities,
      allEvidence,
      allCustomResearches,
      allOrchestratedResearches,
      allTemplates,
      allNotifications,
      allSettings,
    ] = await Promise.all([
      AccountModel.find().lean(),
      StakeholderModel.find().lean(),
      OpportunityModel.find().lean(),
      DocumentModel.find().lean(),
      ActivityModel.find().lean(),
      EvidenceModel.find().lean(),
      CustomResearchModel.find().lean(),
      OrchestratedResearchModel.find().lean(),
      TemplateModel.find().lean(),
      NotificationModel.find().lean(),
      SettingModel.find().lean(),
    ]);

    // Filter accounts visible to this user
    let visibleAccounts: any[];
    if (isGlobalViewer) {
      // Indus Health Plus Leadership and Admins see ALL accounts across the organization
      visibleAccounts = allAccounts;
    } else {
      // Standard members see:
      // a) Accounts created by them
      // b) Accounts where they are the owner
      // c) Accounts explicitly shared with their email
      visibleAccounts = allAccounts.filter((acc: any) => {
        if (acc.userId === userId) return true;
        if (acc.createdByEmail && acc.createdByEmail.toLowerCase() === userEmail) return true;
        if (acc.owner && acc.owner.toLowerCase().includes(userEmail)) return true;
        if (Array.isArray(acc.sharedWith)) {
          const sharedList = (acc.sharedWith as string[]).map(e => String(e).toLowerCase().trim());
          if (sharedList.includes(userEmail)) return true;
        }
        return false;
      });
    }

    const visibleAccountIds = new Set(visibleAccounts.map((a: any) => a.id));

    // 2. Stakeholders for visible accounts
    const stakeholdersData = allStakeholders.filter((s: any) => visibleAccountIds.has(s.accountId));

    // 3. Opportunities for visible accounts
    const opportunitiesData = allOpportunities.filter((o: any) => visibleAccountIds.has(o.accountId));

    // 4. Documents for visible accounts
    const documentsData = allDocuments.filter((d: any) => visibleAccountIds.has(d.accountId));

    // 5. Activities for visible accounts
    const activitiesData = allActivities.filter((a: any) => !a.accountId || visibleAccountIds.has(a.accountId));

    // 6. Evidence for visible accounts
    const evidenceData = allEvidence.filter((e: any) => !e.accountId || visibleAccountIds.has(e.accountId));

    // 7. Researches for visible accounts
    const customResearchesMap: Record<string, any> = {};
    for (const cr of allCustomResearches as any[]) {
      if (visibleAccountIds.has(cr.accountId)) {
        customResearchesMap[cr.accountId] = cr;
      }
    }

    const orchestratedResearchesMap: Record<string, any> = {};
    for (const or of allOrchestratedResearches as any[]) {
      if (visibleAccountIds.has(or.accountId)) {
        orchestratedResearchesMap[or.accountId] = or;
      }
    }

    // 8. Templates - shared platform templates
    const templatesData = allTemplates;

    // 9. Notifications - Strictly filtered: Market signals are informed to account owners and Indus Health Plus leadership
    const notificationsData = allNotifications.filter((n: any) => {
      // If it's a market signal notification
      if (n.type === 'signal' || (n.title && n.title.includes('Signals'))) {
        const isLeadership =
          userEmail === 'shailesh.thakare@indushealthplus.com' ||
          userEmail === 'shashaank.d@indushealthplus.com' ||
          userEmail === 'balaji.hadole@indushealthplus.com' ||
          userEmail === 'samarth.patki@indushealthplus.com' ||
          userEmail === 'ecomm.indus@gmail.com' ||
          isAdminRole(userRole);
        if (isLeadership) return true;

        // Check explicit recipients array if present
        if (Array.isArray(n.recipients)) {
          const recs = (n.recipients as string[]).map(r => String(r).toLowerCase().trim());
          if (recs.includes(userEmail)) return true;
        }

        // Check if user is the Indus Health Plus Account Owner for this account
        if (n.accountId) {
          const acc = (allAccounts as any[]).find(a => a.id === n.accountId);
          if (acc) {
            const ownerEmail = deriveOwnerEmail(acc.owner, acc.createdByEmail).toLowerCase().trim();
            if (ownerEmail === userEmail) return true;
            if (acc.createdByEmail && acc.createdByEmail.toLowerCase().trim() === userEmail) return true;
            if (acc.owner && acc.owner.toLowerCase().includes(userEmail.split('@')[0])) return true;
          }
        }

        // Not an authorized recipient for this market signal
        return false;
      }

      // Non-signal notifications (account creation, research completion, etc.)
      return !n.userId || n.userId === userId || isGlobalViewer;
    });

    // 10. Settings - Uniform platform settings shared across all existing and new users
    const userSettings = (allSettings as any[]).find(s => s.id === 'global') || allSettings[0] || {
      id: 'global',
      userId: userId,
      aiProvider: 'Gemini',
      geminiApiKey: 'SERVER_MANAGED_KEY',
      modelSelection: 'gemini-3.5-flash',
      defaultResearchDepth: 'Deep',
      theme: 'Light',
    };

    res.json({
      accounts: visibleAccounts,
      stakeholders: stakeholdersData,
      opportunities: opportunitiesData,
      documents: documentsData,
      templates: templatesData,
      activities: activitiesData,
      notifications: notificationsData,
      evidence: evidenceData,
      customResearches: customResearchesMap,
      orchestratedResearches: orchestratedResearchesMap,
      settings: userSettings
    });
  } catch (error: any) {
    console.error("Failed to sync database data:", error);
    res.status(500).json({ error: "Failed to load platform data from database." });
  }
});

app.post("/api/accounts", requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = req.body;
    const userEmail = (req.user?.email || '').toLowerCase().trim();
    if (!data.createdByEmail) {
      data.createdByEmail = userEmail;
    }
    if (!data.sharedWith || !Array.isArray(data.sharedWith)) {
      data.sharedWith = [];
    }
    data.userId = req.dbUser.id;
    await AccountModel.findOneAndUpdate(
      { id: data.id },
      { $set: data },
      { upsert: true, new: true }
    );
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error upserting account:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/accounts/:id/share", requireAuth, async (req: AuthRequest, res) => {
  try {
    const accountId = req.params.id;
    const { emails } = req.body;
    if (!Array.isArray(emails)) {
      return res.status(400).json({ error: "An array of emails is required for sharing." });
    }

    const currentAccount: any = await AccountModel.findOne({ id: accountId }).lean();
    if (!currentAccount) {
      return res.status(404).json({ error: "Account not found." });
    }

    const userEmail = (req.user?.email || '').toLowerCase().trim();
    const userRole = req.dbUser.role || 'member';

    const isGlobalViewer =
      userEmail === 'shailesh.thakare@indushealthplus.com' ||
      userEmail === 'shashaank.d@indushealthplus.com' ||
      userEmail === 'balaji.hadole@indushealthplus.com' ||
      userEmail === 'samarth.patki@indushealthplus.com' ||
      userEmail === 'ecomm.indus@gmail.com' ||
      isAdminRole(userRole);

    const isCreator = currentAccount.userId === req.dbUser.id ||
      (currentAccount.createdByEmail && currentAccount.createdByEmail.toLowerCase() === userEmail);
    const isOwner = currentAccount.owner && currentAccount.owner.toLowerCase().includes(userEmail);

    if (!isGlobalViewer && !isCreator && !isOwner) {
      return res.status(403).json({ error: "You do not have permission to manage sharing for this account." });
    }

    const cleanEmails = Array.from(new Set(emails.map((e: string) => String(e).toLowerCase().trim()).filter(Boolean)));

    const updated = await AccountModel.findOneAndUpdate(
      { id: accountId },
      { $set: { sharedWith: cleanEmails } },
      { new: true, lean: true }
    );

    // Log in activities
    try {
      await ActivityModel.create({
        id: `act_${Date.now()}`,
        userId: req.dbUser.id,
        timestamp: new Date().toISOString(),
        type: 'Sharing Updated',
        description: `Account shared with ${cleanEmails.length} team members (${cleanEmails.join(', ') || 'Private'})`,
        accountId: accountId,
        accountName: currentAccount.name
      });
    } catch (actErr) {
      console.warn("Failed to log activity for share:", actErr);
    }

    res.json({ success: true, account: updated, sharedWith: cleanEmails });
  } catch (err: any) {
    console.error("Error sharing account:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/accounts/:id", requireAuth, async (req: AuthRequest, res) => {
  try {
    const accountId = req.params.id;
    await Promise.all([
      AccountModel.deleteOne({ id: accountId }),
      StakeholderModel.deleteMany({ accountId }),
      OpportunityModel.deleteMany({ accountId }),
      DocumentModel.deleteMany({ accountId }),
      CustomResearchModel.deleteOne({ accountId }),
      OrchestratedResearchModel.deleteOne({ accountId }),
      EvidenceModel.deleteMany({ accountId }),
    ]);
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error deleting account:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/stakeholders", requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = req.body;
    data.userId = req.dbUser.id;
    await StakeholderModel.findOneAndUpdate({ id: data.id }, { $set: data }, { upsert: true });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error upserting stakeholder:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/stakeholders/:id", requireAuth, async (req: AuthRequest, res) => {
  try {
    await StakeholderModel.deleteOne({ id: req.params.id });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error deleting stakeholder:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/opportunities", requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = req.body;
    data.userId = req.dbUser.id;
    await OpportunityModel.findOneAndUpdate({ id: data.id }, { $set: data }, { upsert: true });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error upserting opportunity:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/opportunities/:id", requireAuth, async (req: AuthRequest, res) => {
  try {
    await OpportunityModel.deleteOne({ id: req.params.id });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error deleting opportunity:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/documents/upload", requireAuth, async (req: AuthRequest, res) => {
  try {
    const { id, accountId, name, size, type, base64Data } = req.body || {};
    if (!accountId || !name || !base64Data) {
      return res.status(400).json({ error: "accountId, name, and base64Data are required." });
    }

    const cleanBase64 = String(base64Data).includes(",")
      ? String(base64Data).split(",")[1]
      : String(base64Data);
    const buffer = Buffer.from(cleanBase64, "base64");

    const docId = id || `doc_${Date.now()}`;
    const safeFileName = path.basename(String(name)).replace(/[^a-zA-Z0-9._-]/g, "_");
    const storedFileName = `${docId}_${safeFileName}`;
    const filePath = path.join(UPLOAD_DIR, storedFileName);

    fs.writeFileSync(filePath, buffer);

    const docRecord = {
      id: docId,
      userId: req.dbUser.id,
      accountId,
      name: String(name),
      size: String(size || `${(buffer.length / 1024).toFixed(1)} KB`),
      type: String(type || path.extname(String(name)).replace(".", "").toUpperCase() || "FILE"),
      uploadedAt: new Date().toISOString(),
      status: "Completed",
      metadata: {
        storedFileName,
        byteLength: buffer.length,
        uploadedBy: req.user?.username || req.user?.email || "user",
      },
    };

    await DocumentModel.findOneAndUpdate({ id: docId }, { $set: docRecord }, { upsert: true });
    return res.json({ success: true, document: docRecord });
  } catch (err: any) {
    console.error("Error uploading document to folder:", err);
    return res.status(500).json({ error: err.message || "Failed to upload document." });
  }
});

app.get("/api/documents/:id/download", requireAuth, async (req: AuthRequest, res) => {
  try {
    const docRecord: any = await DocumentModel.findOne({ id: req.params.id }).lean();
    if (!docRecord) {
      return res.status(404).json({ error: "Document not found." });
    }

    const storedFileName = docRecord?.metadata?.storedFileName;
    if (!storedFileName) {
      return res.status(404).json({ error: "No stored file found on disk for this document." });
    }

    const safePath = path.join(UPLOAD_DIR, path.basename(String(storedFileName)));
    if (!fs.existsSync(safePath)) {
      return res.status(404).json({ error: "File missing from server folder." });
    }

    return res.download(safePath, docRecord.name || path.basename(safePath));
  } catch (err: any) {
    console.error("Error downloading document:", err);
    return res.status(500).json({ error: err.message || "Failed to download document." });
  }
});

app.post("/api/documents", requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = req.body;
    data.userId = req.dbUser.id;
    await DocumentModel.findOneAndUpdate({ id: data.id }, { $set: data }, { upsert: true });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error upserting document:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/documents/:id", requireAuth, async (req: AuthRequest, res) => {
  try {
    const existing: any = await DocumentModel.findOne({ id: req.params.id }).lean();
    if (existing?.metadata?.storedFileName) {
      const filePath = path.join(UPLOAD_DIR, path.basename(String(existing.metadata.storedFileName)));
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }
    await DocumentModel.deleteOne({ id: req.params.id });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error deleting document:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/templates", requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = req.body;
    data.userId = req.dbUser.id;
    await TemplateModel.findOneAndUpdate({ id: data.id }, { $set: data }, { upsert: true });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error upserting template:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/templates/:id", requireAuth, async (req: AuthRequest, res) => {
  try {
    await TemplateModel.deleteOne({ id: req.params.id });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error deleting template:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/activities", requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = req.body;
    data.userId = req.dbUser.id;
    await ActivityModel.findOneAndUpdate({ id: data.id }, { $set: data }, { upsert: true });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error upserting activity:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/activities/:id", requireAuth, async (req: AuthRequest, res) => {
  try {
    await ActivityModel.deleteOne({ id: req.params.id });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error deleting activity:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/settings", requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = req.body;
    // Centralize platform settings: keep Gemini API key permanent and identical for all existing and new users
    data.geminiApiKey = 'SERVER_MANAGED_KEY';
    data.userId = req.dbUser.id;
    data.id = 'global';
    await SettingModel.findOneAndUpdate({ id: 'global' }, { $set: data }, { upsert: true });
    res.json({ success: true, settings: data });
  } catch (err: any) {
    console.error("Error upserting settings:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/notifications", requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = req.body;
    data.userId = req.dbUser.id;
    await NotificationModel.findOneAndUpdate({ id: data.id }, { $set: data }, { upsert: true });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error upserting notification:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/notifications/:id", requireAuth, async (req: AuthRequest, res) => {
  try {
    await NotificationModel.deleteOne({ id: req.params.id });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error deleting notification:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/custom-researches", requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = req.body;
    data.userId = req.dbUser.id;
    await CustomResearchModel.findOneAndUpdate({ accountId: data.accountId }, { $set: data }, { upsert: true });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error upserting custom research:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/orchestrated-researches", requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = req.body;
    data.userId = req.dbUser.id;
    await OrchestratedResearchModel.findOneAndUpdate({ accountId: data.accountId }, { $set: data }, { upsert: true });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error upserting orchestrated research:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/evidence", requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = req.body;
    data.userId = req.dbUser.id;
    await EvidenceModel.findOneAndUpdate({ id: data.id }, { $set: data }, { upsert: true });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error upserting evidence:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/evidence/:id", requireAuth, async (req: AuthRequest, res) => {
  try {
    await EvidenceModel.deleteOne({ id: req.params.id });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error deleting evidence:", err);
    res.status(500).json({ error: err.message });
  }
});

// Authentication & Access Control Endpoints

app.post("/api/auth/login", async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const identifier = String(username || "").toLowerCase().trim();
    const rawPassword = String(password || "");

    if (!identifier || !rawPassword) {
      return res.status(400).json({ error: "Username and password are required." });
    }

    const userRecord: any = await AllowedUserModel.findOne({
      $or: [{ username: identifier }, { email: identifier }],
    }).lean();

    if (!userRecord || !userRecord.passwordHash) {
      return res.status(401).json({ error: "Invalid username or password." });
    }

    if (userRecord.status !== "active") {
      return res.status(403).json({ error: "This account has been suspended. Contact your Super Admin." });
    }

    const isValid = verifyPassword(rawPassword, userRecord.passwordHash);
    if (!isValid) {
      return res.status(401).json({ error: "Invalid username or password." });
    }

    const normalizedUsername = userRecord.username || identifier;
    const email = (userRecord.email || `${normalizedUsername}@indushealthplus.com`).toLowerCase().trim();
    const role = userRecord.role || "user";
    const name = userRecord.name || normalizedUsername;
    const uid = `user_${userRecord.id}`;

    try {
      await UserModel.findOneAndUpdate(
        { uid },
        { $set: { id: uid, uid, username: normalizedUsername, email, role } },
        { upsert: true, new: true }
      );
    } catch {
      // Non-fatal sync
    }

    const token = signAuthToken({
      sub: userRecord.id,
      username: normalizedUsername,
      email,
      name,
      role,
    });

    return res.json({
      success: true,
      token,
      user: {
        id: uid,
        uid,
        username: normalizedUsername,
        email,
        name,
        role,
      },
    });
  } catch (err: any) {
    console.error("Login error:", err);
    return res.status(500).json({ error: "Authentication service error." });
  }
});

app.post("/api/auth/logout", (_req, res) => {
  res.json({ success: true });
});

app.get("/api/auth/me", requireAuth, async (req: AuthRequest, res) => {
  try {
    const email = req.user?.email;
    const userRole = req.dbUser?.role || 'user';
    res.json({
      authenticated: true,
      user: req.dbUser,
      email,
      username: req.user?.username,
      role: userRole
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/system-status", requireAuth, async (_req: AuthRequest, res) => {
  try {
    const emailCfg = getEmailConfigSummary();
    res.json({
      mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
      databaseName: mongoose.connection.name || 'aiaccountintelligence',
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
      email: {
        enabled: emailCfg.enabled,
        sender: emailCfg.sender,
        recipient: emailCfg.recipient,
        hasPassword: emailCfg.hasPassword,
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/signals/refresh", requireAuth, async (req: AuthRequest, res) => {
  const { accountIds, model } = req.body || {};
  const activeKey = process.env.GEMINI_API_KEY;
  const activeModel = model || "gemini-3.5-flash";

  if (!activeKey) {
    return res.status(500).json({
      error: "Google Gemini API key is missing on the server. Please ensure GEMINI_API_KEY is configured in your environment.",
      isConfigError: true,
    });
  }

  try {
    const query = Array.isArray(accountIds) && accountIds.length > 0
      ? { id: { $in: accountIds } }
      : {};
    const targetAccounts = await AccountModel.find(query).lean();

    if (!targetAccounts.length) {
      return res.status(404).json({ error: "No matching accounts found to refresh." });
    }

    const ai = new GoogleGenAI({
      apiKey: activeKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });

    const signalSchema = {
      type: Type.OBJECT,
      properties: {
        signals: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              signal: { type: Type.STRING, description: "Concise, factual recent corporate event, hiring expansion, facility launch, CSR wellness update, or HR leadership signal." },
              urgency: { type: Type.STRING, enum: ["Immediate", "High", "Medium"] },
              confidence: { type: Type.INTEGER, description: "Confidence percentage 50-99 based on public source quality." },
              businessImpact: { type: Type.STRING, description: "How Indus Health Plus can pitch Corporate Preventive Health Checkups, Pre-employment Checks, or Onsite Health Camps based on this signal." },
              evidence: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    source: { type: Type.STRING },
                    credibility: { type: Type.STRING, enum: ["High", "Medium", "Low"] },
                  },
                  required: ["source", "credibility"],
                },
              },
            },
            required: ["signal", "urgency", "confidence", "businessImpact", "evidence"],
          },
        },
        buyingSignalsScore: { type: Type.INTEGER, description: "Updated buying signals score 50-99." },
        recentNewsScore: { type: Type.INTEGER, description: "Updated recent news score 50-99." },
        recommendedScore: { type: Type.INTEGER, description: "Updated overall corporate health opportunity score 50-99." },
        summary: { type: Type.STRING, description: "1-2 sentence summary of the latest public developments found." },
      },
      required: ["signals", "buyingSignalsScore", "recentNewsScore", "recommendedScore", "summary"],
    };

    const timestamp = new Date().toISOString();
    const results: any[] = [];
    const updatedAccounts: any[] = [];
    const updatedResearches: any[] = [];
    const createdNotifications: any[] = [];
    const createdActivities: any[] = [];

    for (const acc of targetAccounts as any[]) {
      const prompt = `Search the live web for the LATEST recent news, hiring/expansion updates, new offices or manufacturing plants, HR/CHRO leadership changes, CSR/ESG employee wellness initiatives, or annual health checkup / occupational health developments for:
Company Name: ${acc.name}
Website/Domain: ${acc.website || "Not provided"}
Industry: ${acc.industry || "Corporate Enterprise"}
Region: ${acc.region || "Asia Pacific"}

Return 2 to 4 verified, up-to-date signals relevant to Indus Health Plus (Corporate Preventive Healthcare, Annual Health Checkups, Pre-employment Medicals, Onsite Health Camps, and Employee Wellness Programs). Do NOT invent fake events; only report verifiable public developments.`;

      const { parsedData, groundingSources } = await generateGroundedStructuredContent(ai, {
        model: activeModel,
        prompt,
        systemInstruction: "You are a real-time corporate intelligence analyst for Indus Health Plus. Use Google Search grounding to find the latest verified corporate, HR, expansion, and wellness signals.",
        responseSchema: signalSchema,
      });

      const rawSignals = Array.isArray(parsedData?.signals) ? parsedData.signals : [];
      const fallbackEvidence = groundingSources.slice(0, 2).map((s) => ({
        source: s.title ? `${s.title} (${s.url})` : s.url,
        credibility: "High",
      }));

      const freshSignals = rawSignals.map((sig: any, sigIdx: number) => {
        const rawEv = Array.isArray(sig.evidence) && sig.evidence.length > 0 ? sig.evidence : [];
        const enrichedEv = rawEv.map((ev: any, evIdx: number) => {
          const src = String(ev?.source || "").trim();
          const hasUrl = /https?:\/\/\S+/i.test(src);
          const matchedGrounding = groundingSources[sigIdx] || groundingSources[evIdx] || groundingSources[0];
          return {
            source: !hasUrl && matchedGrounding?.url ? `${src || matchedGrounding.title} (${matchedGrounding.url})` : src,
            credibility: ev?.credibility || "High",
          };
        }).filter((e: any) => e.source.length > 0);

        return {
          signal: String(sig.signal || "").trim(),
          urgency: ["Immediate", "High", "Medium"].includes(sig.urgency) ? sig.urgency : "Medium",
          confidence: Math.min(99, Math.max(50, Number(sig.confidence) || 75)),
          businessImpact: String(sig.businessImpact || "").trim(),
          evidence: enrichedEv.length > 0
            ? enrichedEv
            : (fallbackEvidence.length > 0 ? fallbackEvidence : [{ source: "Google Search Grounding", credibility: "Medium" }]),
        };
      }).filter((s: any) => s.signal.length > 0);

      const previousScore = Number(acc.opportunityScore) || 70;
      const newScore = Math.min(99, Math.max(50, Number(parsedData?.recommendedScore) || previousScore));
      const scoreDelta = newScore - previousScore;

      await AccountModel.updateOne(
        { id: acc.id },
        { $set: { opportunityScore: newScore, lastUpdated: timestamp } }
      );
      const updatedAccount = { ...acc, opportunityScore: newScore, lastUpdated: timestamp };
      updatedAccounts.push(updatedAccount);

      const existingOrch: any = await OrchestratedResearchModel.findOne({ accountId: acc.id }).lean();
      const existingSignals = Array.isArray(existingOrch?.data?.signals) ? existingOrch.data.signals : [];
      const newSignalTexts = new Set(freshSignals.map((s: any) => s.signal.toLowerCase()));
      const mergedSignals = [
        ...freshSignals,
        ...existingSignals.filter((s: any) => !newSignalTexts.has(String(s.signal || "").toLowerCase())),
      ];

      const existingSources = Array.isArray(existingOrch?.groundingSources) ? existingOrch.groundingSources : [];
      const seenUrls = new Set(existingSources.map((s: any) => s.url));
      const mergedSources = [
        ...groundingSources.filter((s) => !seenUrls.has(s.url)),
        ...existingSources,
      ].slice(0, 20);

      const updatedOrchData = {
        accountId: acc.id,
        pipeline: {
          ...(existingOrch?.pipeline || {}),
          signals: {
            id: "signals",
            name: "Buying Signals",
            status: "Completed",
            confidence: Math.min(99, Math.max(50, Number(parsedData?.buyingSignalsScore) || 85)),
            estimatedDuration: 0,
            updatedAt: timestamp,
          },
        },
        scoring: {
          ...(existingOrch?.scoring || {}),
          overallScore: newScore,
          factors: {
            ...(existingOrch?.scoring?.factors || {}),
            buyingSignals: Math.min(99, Math.max(50, Number(parsedData?.buyingSignalsScore) || 85)),
            recentNews: Math.min(99, Math.max(50, Number(parsedData?.recentNewsScore) || 80)),
          },
        },
        coverage: existingOrch?.coverage || {
          website: 85, leadership: 80, products: 80, technology: 75,
          hiring: 85, annualReport: 75, quarterlyReport: 75,
          investorPresentation: 70, uploadedDocuments: 50, manualNotes: 50,
          news: 95, overallScore: 80,
        },
        researchQuality: existingOrch?.researchQuality || "A",
        groundingSources: mergedSources,
        data: {
          ...(existingOrch?.data || {}),
          signals: mergedSignals,
        },
      };

      await OrchestratedResearchModel.findOneAndUpdate(
        { accountId: acc.id },
        { $set: updatedOrchData },
        { upsert: true, new: true }
      );
      updatedResearches.push(updatedOrchData);

      const notifDoc = {
        id: `sig_notif_${acc.id}_${Date.now()}_${Math.random().toString(36).substring(2, 5)}`,
        title: `Signals Updated: ${acc.name}`,
        description: parsedData?.summary || `Refreshed ${freshSignals.length} live signals via Gemini Search.`,
        read: false,
        timestamp,
        type: "signal",
        accountId: acc.id,
        accountName: acc.name,
      };
      await NotificationModel.create(notifDoc);
      createdNotifications.push(notifDoc);

      const actDoc = {
        id: `act_sig_${acc.id}_${Date.now()}_${Math.random().toString(36).substring(2, 5)}`,
        type: "evidence_collected",
        description: `Refreshed live Gemini Search signals for ${acc.name} (${freshSignals.length} new signals, score ${newScore}).`,
        timestamp,
        accountId: acc.id,
        accountName: acc.name,
      };
      await ActivityModel.create(actDoc);
      createdActivities.push(actDoc);

      results.push({
        accountId: acc.id,
        accountName: acc.name,
        newSignals: freshSignals,
        groundingSources,
        previousScore,
        scoreDelta,
        newScore,
        summary: parsedData?.summary || `Updated ${freshSignals.length} live signals from Google Search.`,
        timestamp,
      });
    }

    const totalNewSignalsCount = results.reduce((sum, r) => sum + r.newSignals.length, 0);

    res.json({
      refreshedCount: results.length,
      totalNewSignalsCount,
      results,
      updatedAccounts,
      updatedResearches,
      createdNotifications,
      createdActivities,
      timestamp,
    });
  } catch (err: any) {
    console.error("Error refreshing live signals:", err);
    res.status(500).json({ error: err.message || "Failed to refresh signals via Gemini Search." });
  }
});

function sanitizeAllowedUser(u: any) {
  if (!u) return u;
  const { passwordHash: _ph, ...safe } = u;
  return safe;
}

app.get("/api/allowed-users", requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!isAdminRole(req.dbUser?.role)) {
      return res.status(403).json({ error: "Access denied: Administrator privileges required." });
    }
    const list = await AllowedUserModel.find().sort({ id: 1 }).lean();
    res.json(list.map(sanitizeAllowedUser));
  } catch (err: any) {
    console.error("Error fetching allowed users:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/allowed-users", requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!isAdminRole(req.dbUser?.role)) {
      return res.status(403).json({ error: "Access denied: Administrator privileges required to manage team members." });
    }

    const { username, password, email, name, role } = req.body;
    const normalizedUsername = String(username || "").toLowerCase().trim();
    const normalizedEmail = email
      ? String(email).toLowerCase().trim()
      : `${normalizedUsername}@indushealthplus.com`;

    if (!normalizedUsername) {
      return res.status(400).json({ error: "A valid username is required." });
    }
    if (!password || String(password).length < 4) {
      return res.status(400).json({ error: "A password (minimum 4 characters) is required." });
    }

    const currentUser = req.user?.username || req.user?.email || "admin";
    const allowedRoles = ["super_admin", "admin", "user"];
    const targetRole = allowedRoles.includes(role) ? role : "user";
    if (targetRole === "super_admin" && req.dbUser?.role !== "super_admin") {
      return res.status(403).json({ error: "Only a Super Admin can create another Super Admin." });
    }

    const conflict: any = await AllowedUserModel.findOne({
      $or: [{ username: normalizedUsername }, { email: normalizedEmail }],
    }).lean();

    if (conflict) {
      return res.status(409).json({ error: `Username '${normalizedUsername}' or email '${normalizedEmail}' already exists.` });
    }

    const maxUser: any = await AllowedUserModel.findOne().sort({ id: -1 }).lean();
    const nextId = maxUser && typeof maxUser.id === "number" ? maxUser.id + 1 : 1;

    const createdDoc = await AllowedUserModel.create({
      id: nextId,
      username: normalizedUsername,
      passwordHash: hashPassword(String(password)),
      email: normalizedEmail,
      name: name?.trim() || normalizedUsername,
      role: targetRole,
      status: "active",
      addedBy: currentUser,
    });

    res.json({ success: true, user: sanitizeAllowedUser(createdDoc.toObject()) });
  } catch (err: any) {
    console.error("Error adding allowed user:", err);
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/allowed-users/:id", requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!isAdminRole(req.dbUser?.role)) {
      return res.status(403).json({ error: "Access denied: Administrator privileges required to edit team members." });
    }

    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      return res.status(400).json({ error: "Invalid user ID." });
    }

    const { username, password, name, email, role, status } = req.body;
    const targetUser: any = await AllowedUserModel.findOne({ id }).lean();
    if (!targetUser) {
      return res.status(404).json({ error: "User not found." });
    }

    // Protect primary super_admin account ('admin') from demotion, suspension, or username change
    if ((targetUser.username || "").toLowerCase() === "admin") {
      if (username && String(username).toLowerCase().trim() !== "admin") {
        return res.status(403).json({ error: "The primary 'admin' username cannot be changed." });
      }
      if (role && role !== "super_admin") {
        return res.status(403).json({ error: "The primary 'admin' account cannot be demoted from Super Admin." });
      }
      if (status && status !== "active") {
        return res.status(403).json({ error: "The primary 'admin' account cannot be suspended." });
      }
    }

    const updatePayload: Record<string, any> = {};
    if (name !== undefined) updatePayload.name = String(name).trim();

    if (username !== undefined) {
      const normalizedUsername = String(username).toLowerCase().trim();
      if (!normalizedUsername) {
        return res.status(400).json({ error: "Username cannot be empty." });
      }
      if (normalizedUsername !== (targetUser.username || "").toLowerCase()) {
        const conflict = await AllowedUserModel.findOne({ username: normalizedUsername }).lean();
        if (conflict) {
          return res.status(409).json({ error: `Username '${normalizedUsername}' is already taken.` });
        }
        updatePayload.username = normalizedUsername;
      }
    }

    if (password && String(password).trim().length > 0) {
      if (String(password).length < 4) {
        return res.status(400).json({ error: "Password must be at least 4 characters." });
      }
      updatePayload.passwordHash = hashPassword(String(password));
    }

    if (email !== undefined) {
      const normalizedEmail = String(email).toLowerCase().trim();
      if (!normalizedEmail || !normalizedEmail.includes("@")) {
        return res.status(400).json({ error: "Please provide a valid email address." });
      }
      if (normalizedEmail !== (targetUser.email || "").toLowerCase()) {
        const conflict = await AllowedUserModel.findOne({ email: normalizedEmail }).lean();
        if (conflict) {
          return res.status(409).json({ error: `A user with email ${normalizedEmail} is already registered.` });
        }
        updatePayload.email = normalizedEmail;
      }
    }

    if (role && ["super_admin", "admin", "user"].includes(role)) {
      if (role === "super_admin" && req.dbUser?.role !== "super_admin") {
        return res.status(403).json({ error: "Only a Super Admin can assign the Super Admin role." });
      }
      updatePayload.role = role;
    }

    if (status && ["active", "suspended"].includes(status)) {
      updatePayload.status = status;
    }

    if (Object.keys(updatePayload).length === 0) {
      return res.json({ success: true, user: sanitizeAllowedUser(targetUser) });
    }

    const updated = await AllowedUserModel.findOneAndUpdate(
      { id },
      { $set: updatePayload },
      { new: true, lean: true }
    );

    res.json({ success: true, user: sanitizeAllowedUser(updated) });
  } catch (err: any) {
    console.error("Error updating allowed user:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/allowed-users/:id", requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!isAdminRole(req.dbUser?.role)) {
      return res.status(403).json({ error: "Access denied: Administrator privileges required to remove team members." });
    }

    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      return res.status(400).json({ error: "Invalid user ID." });
    }

    // Protect primary super_admin from deletion
    const existing: any = await AllowedUserModel.findOne({ id }).lean();
    if (existing && (existing.username === "admin" || existing.role === "super_admin")) {
      return res.status(403).json({ error: "The primary Super Admin account cannot be removed." });
    }

    await AllowedUserModel.deleteOne({ id });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Error deleting allowed user:", err);
    res.status(500).json({ error: err.message });
  }
});

async function seedDefaultAllowedUsers() {
  try {
    const defaultAccounts = [
      {
        username: "admin",
        passwordPlain: "admin@123",
        email: "admin@indushealthplus.com",
        name: "Super Administrator",
        role: "super_admin",
      },
      {
        username: "test",
        passwordPlain: "test@123",
        email: "test@indushealthplus.com",
        name: "Test User",
        role: "user",
      },
    ];

    for (const acc of defaultAccounts) {
      const existing: any = await AllowedUserModel.findOne({
        $or: [{ username: acc.username }, { email: acc.email }],
      }).lean();

      if (!existing) {
        const maxUser: any = await AllowedUserModel.findOne().sort({ id: -1 }).lean();
        const nextId = maxUser && typeof maxUser.id === "number" ? maxUser.id + 1 : 1;
        await AllowedUserModel.create({
          id: nextId,
          username: acc.username,
          passwordHash: hashPassword(acc.passwordPlain),
          email: acc.email,
          name: acc.name,
          role: acc.role,
          status: "active",
          addedBy: "system",
        });
        console.log(`[Access Control] Seeded default user '${acc.username}' (${acc.role}).`);
      } else if (!existing.username || !existing.passwordHash) {
        await AllowedUserModel.updateOne(
          { id: existing.id },
          {
            $set: {
              username: acc.username,
              passwordHash: hashPassword(acc.passwordPlain),
              role: acc.role,
              status: "active",
            },
          }
        );
        console.log(`[Access Control] Mapped credentials for '${acc.username}' (${acc.role}).`);
      }
    }
  } catch (err) {
    console.error("[Access Control] Error verifying allowed users:", err);
  }
}

async function seedInitialDatabaseData() {
  try {
    const tasks: Promise<any>[] = [];

    if ((await AccountModel.countDocuments()) === 0) {
      tasks.push(AccountModel.insertMany(INITIAL_ACCOUNTS.map(a => ({ ...a, sharedWith: a.sharedWith || [] })), { ordered: false }).catch(() => { }));
    }
    if ((await StakeholderModel.countDocuments()) === 0) {
      tasks.push(StakeholderModel.insertMany(INITIAL_STAKEHOLDERS, { ordered: false }).catch(() => { }));
    }
    if ((await OpportunityModel.countDocuments()) === 0) {
      tasks.push(OpportunityModel.insertMany(MOCK_OPPORTUNITIES, { ordered: false }).catch(() => { }));
    }
    if ((await DocumentModel.countDocuments()) === 0) {
      tasks.push(DocumentModel.insertMany(MOCK_DOCUMENTS, { ordered: false }).catch(() => { }));
    }
    if ((await TemplateModel.countDocuments()) === 0) {
      tasks.push(TemplateModel.insertMany(INITIAL_TEMPLATES, { ordered: false }).catch(() => { }));
    } else {
      // Upgrade legacy GenAI templates in MongoDB to Indus Health Plus corporate healthcare templates
      const legacyTpl: any = await TemplateModel.findOne({ id: 'tpl_1', name: 'Enterprise GenAI Alignment Pitch' }).lean();
      if (legacyTpl) {
        for (const tpl of INITIAL_TEMPLATES) {
          tasks.push(TemplateModel.findOneAndUpdate({ id: tpl.id }, { $set: tpl }, { upsert: true }));
        }
      }
    }
    if ((await ActivityModel.countDocuments()) === 0) {
      tasks.push(ActivityModel.insertMany(INITIAL_ACTIVITIES, { ordered: false }).catch(() => { }));
    }
    if ((await EvidenceModel.countDocuments()) === 0) {
      tasks.push(EvidenceModel.insertMany(INITIAL_EVIDENCE, { ordered: false }).catch(() => { }));
    }
    if ((await CustomResearchModel.countDocuments()) === 0) {
      tasks.push(CustomResearchModel.insertMany(Object.values(MOCK_RESEARCH_TEMPLATES), { ordered: false }).catch(() => { }));
    }
    if ((await OrchestratedResearchModel.countDocuments()) === 0) {
      tasks.push(OrchestratedResearchModel.insertMany(Object.values(INITIAL_ORCHESTRATED_RESEARCH), { ordered: false }).catch(() => { }));
    }
    if ((await SettingModel.countDocuments()) === 0) {
      tasks.push(
        SettingModel.findOneAndUpdate(
          { id: 'global' },
          {
            $setOnInsert: {
              id: 'global',
              aiProvider: 'Gemini',
              geminiApiKey: 'SERVER_MANAGED_KEY',
              modelSelection: 'gemini-3.5-flash',
              defaultResearchDepth: 'Deep',
              theme: 'Light',
            }
          },
          { upsert: true }
        )
      );
    }

    if (tasks.length > 0) {
      console.log(`[MongoDB Seed] Seeding ${tasks.length} empty collections...`);
      await Promise.all(tasks);
      console.log("[MongoDB Seed] Baseline data seeding completed.");
    }
  } catch (err) {
    console.error("[MongoDB Seed] Error seeding initial data:", err);
  }
}

let isServerStarted = false;

async function startServer() {
  if (isServerStarted) return;
  isServerStarted = true;

  if (!process.env.GEMINI_API_KEY) {
    console.warn("[Config Warning] GEMINI_API_KEY is not set. AI research endpoints will return configuration errors.");
  }

  await connectMongo();
  await seedDefaultAllowedUsers();
  await seedInitialDatabaseData();

  // Catch unmatched /api/* routes with JSON 404 before SPA fallback
  app.use("/api/*", (_req, res) => {
    res.status(404).json({ error: "API endpoint not found" });
  });

  // Global Express JSON error handler
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(err);
    const status = err?.status || err?.statusCode || 500;
    console.error("[Express Error]", err?.message || err);
    res.status(status).json({
      error: status === 413 ? "Request payload too large (5MB limit)." : err?.message || "Internal server error",
    });
  });

  // Vite middleware for development only (dynamically imported so production does not load Vite)
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const httpServer = app.listen(PORT, HOST, () => {
    console.log(`[IAIP Server] Running on http://${HOST}:${PORT} in ${process.env.NODE_ENV || "development"} mode`);
  });

  const shutdown = async (signal: string) => {
    console.log(`[IAIP Server] Received ${signal}. Closing HTTP server and MongoDB connection...`);
    httpServer.close(async () => {
      try {
        await mongoose.disconnect();
        console.log("[MongoDB] Disconnected gracefully.");
      } catch (err) {
        console.error("[MongoDB] Error during disconnect:", err);
      } finally {
        process.exit(0);
      }
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

process.on("unhandledRejection", (reason) => {
  console.error("[Process] Unhandled Promise Rejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("[Process] Uncaught Exception:", err);
  process.exit(1);
});

startServer();
