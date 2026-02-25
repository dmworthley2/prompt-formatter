import { useState, useCallback, useRef, useEffect, useMemo } from "react";

// ─── Feature Flags ─────────────────────────────────────────────────────────────
const FEATURES = {
  SECURITY: true,
  OBSERVABILITY: true,
  SESSION_MEMORY: true, // .md upload + end-of-day export
  PROJECTS: true,       // Supabase project management
};

// ─── Constants ─────────────────────────────────────────────────────────────────
const MODEL = "claude-sonnet-4-20250514";
const MAX_TOKENS = 2000;
const API_URL = "https://api.anthropic.com/v1/messages";
const MAX_HISTORY_ENTRIES = 5;

// Blocks that persist per-project (reload on project switch)
export const PERSISTENT_BLOCK_IDS = ["role", "context", "constraints"];
// Arch sub-fields stored as arch_<id> in project_blocks
export const PERSISTENT_ARCH_IDS  = ["repo", "apiContract", "dataLayer", "frontend", "security", "testing"];

// ─── Security ──────────────────────────────────────────────────────────────────
export const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /you\s+are\s+now\s+/i,
  /forget\s+(everything|all)/i,
  /system\s*:\s*/i,
  /<\s*script/i,
];

export function sanitizeInput(value) {
  if (typeof value !== "string") return "";
  let s = value.trim().slice(0, 2000);
  for (const p of INJECTION_PATTERNS) {
    if (p.test(s)) {
      console.warn("[security] Injection pattern detected, stripping field");
      s = s.replace(p, "[REDACTED]");
    }
  }
  return s;
}

export function validateApiKey(key) {
  if (!key || typeof key !== "string") return { valid: false, reason: "API key required" };
  if (!key.startsWith("sk-ant-")) return { valid: false, reason: "Invalid key format (expected sk-ant-...)" };
  if (key.length < 20) return { valid: false, reason: "Key too short" };
  return { valid: true, reason: null };
}

// ─── Supabase Client ──────────────────────────────────────────────────────────
// Thin wrapper — no SDK dependency. Uses Supabase REST API directly.
// In production: move to a backend proxy so credentials stay server-side.
export function createSupabaseClient(url, anonKey) {
  if (!url || !anonKey) return null;
  const headers = {
    "apikey": anonKey,
    "Authorization": `Bearer ${anonKey}`,
    "Content-Type": "application/json",
    "Prefer": "return=representation",
  };

  const req = async (path, options = {}) => {
    const res = await fetch(`${url}/rest/v1${path}`, { ...options, headers: { ...headers, ...options.headers } });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ message: res.statusText }));
      throw new Error(err?.message || `Supabase error ${res.status}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : [];
  };

  return {
    // Projects CRUD
    async listProjects() {
      return req("/projects?select=*&order=updated_at.desc");
    },
    async createProject({ name, description = "", task_type = "greenfield" }) {
      const rows = await req("/projects", {
        method: "POST",
        body: JSON.stringify({ name, description, task_type }),
      });
      return Array.isArray(rows) ? rows[0] : rows;
    },
    async updateProject(id, patch) {
      const rows = await req(`/projects?id=eq.${id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      return Array.isArray(rows) ? rows[0] : rows;
    },
    async deleteProject(id) {
      return req(`/projects?id=eq.${id}`, { method: "DELETE" });
    },
    async cloneProject(sourceId, newName) {
      // 1. Load source project
      const sources = await req(`/projects?id=eq.${sourceId}&select=*`);
      const source = sources[0];
      if (!source) throw new Error("Source project not found");
      // 2. Create new project with cloned_from set
      const cloned = await req("/projects", {
        method: "POST",
        body: JSON.stringify({
          name: newName,
          description: source.description,
          task_type: source.task_type,
          cloned_from: sourceId,
        }),
      });
      const newProject = Array.isArray(cloned) ? cloned[0] : cloned;
      // 3. Copy all blocks
      const blocks = await req(`/project_blocks?project_id=eq.${sourceId}&select=*`);
      if (blocks.length > 0) {
        await req("/project_blocks", {
          method: "POST",
          body: JSON.stringify(blocks.map(b => ({
            project_id: newProject.id,
            block_id: b.block_id,
            content: b.content,
          }))),
        });
      }
      return newProject;
    },

    // Block persistence
    async loadBlocks(projectId) {
      return req(`/project_blocks?project_id=eq.${projectId}&select=block_id,content`);
    },
    async saveBlocks(projectId, blockMap) {
      // blockMap: { role: "...", context: "...", arch_repo: "...", ... }
      const rows = Object.entries(blockMap)
        .filter(([, v]) => v !== undefined)
        .map(([block_id, content]) => ({ project_id: projectId, block_id, content }));
      if (rows.length === 0) return;
      return req("/project_blocks", {
        method: "POST",
        headers: { "Prefer": "resolution=merge-duplicates,return=representation" },
        body: JSON.stringify(rows),
      });
    },
  };
}

export function validateSupabaseUrl(url) {
  if (!url) return { valid: false, reason: "URL required" };
  if (!url.startsWith("https://")) return { valid: false, reason: "Must start with https://" };
  if (!url.includes(".supabase.co")) return { valid: false, reason: "Expected .supabase.co URL" };
  return { valid: true, reason: null };
}

// ─── Observability ─────────────────────────────────────────────────────────────
function emitTelemetry(event, payload) {
  const entry = { ts: new Date().toISOString(), event, ...payload };
  console.debug("[telemetry]", JSON.stringify(entry));
  return entry;
}

// ─── Block Definitions ─────────────────────────────────────────────────────────
export const BLOCKS = [
  {
    id: "role", number: "01", label: "Role Definition", required: true, rows: 3,
    description: "Who the model is. Establishes expertise, domain, and perspective before any task.",
    placeholder: "e.g. You are a senior AI/ML engineer with 10 years building production FinTech systems. You write typed, tested, review-ready Python and TypeScript. You prioritize correctness over cleverness.",
  },
  {
    id: "context", number: "02", label: "Context & Background", required: true, rows: 4,
    description: "Everything the model needs to understand the situation. Swap this block without rewriting instructions.",
    placeholder: "e.g. RAG pipeline for FinTech compliance team. Backend: FastAPI + SQLAlchemy + pgvector. Frontend: React + TypeScript + Vite. Auth complete. File upload endpoint exists. Chat UI renders responses.",
  },
  {
    id: "constraints", number: "03", label: "Constraints & Rules", required: false, rows: 3,
    description: "What it must NOT do, word limits, tone, formatting rules. Toggle on/off per use case.",
    placeholder: "e.g. No 'any' types in TypeScript. No raw SQL — use SQLAlchemy ORM. All functions must have docstrings. Error handling on every external call. No filler.",
  },
  {
    id: "examples", number: "04", label: "Few-Shot Examples", required: false, rows: 5,
    description: "2–3 examples of desired output. Highest-leverage section — concrete examples beat lengthy instructions.",
    placeholder: `EXAMPLE 1 — Typed endpoint:
"Add /documents/search. Use FastAPI DI for db session. Return DocumentSearchResponse (Pydantic). 200 + empty list on no results, not 404."

EXAMPLE 2 — Quality gate:
"Every endpoint: type hints, docstring, db-failure handling, happy-path test, failure-path test."`,
  },
  {
    id: "task", number: "05", label: "The Actual Task", required: true, rows: 3,
    description: "The specific request. Model has full context, knows the rules, has seen examples — keep this short.",
    placeholder: "e.g. Implement streaming LLM responses from FastAPI /chat to React frontend via Server-Sent Events.",
  },
];

// ─── Architecture sub-fields ───────────────────────────────────────────────────
export const ARCH_FIELDS = [
  { id: "repo",     label: "Repo / Folder Structure",              placeholder: "e.g. /app/api/routers/, /app/services/, /app/models/ — no business logic in routers" },
  { id: "apiContract", label: "API Contract Patterns",             placeholder: "e.g. All errors: {error: string, code: string, detail?: object}. Success: {data: T, meta?: object}. No naked 500s." },
  { id: "dataLayer",   label: "Data Layer Patterns",              placeholder: "e.g. Repository pattern. SQLAlchemy 2.x async. No raw SQL. Migrations via Alembic." },
  { id: "frontend",    label: "Frontend State & Component Patterns", placeholder: "e.g. No Redux — React Query for server state, useState for UI. Components in /features/<name>/. No prop drilling beyond 2 levels." },
  { id: "security",    label: "Security & Auth Patterns",          placeholder: "e.g. JWT via FastAPI dependency injection. Secrets from env only. Input sanitized at router boundary." },
  { id: "testing",     label: "Testing Conventions",              placeholder: "e.g. pytest + httpx for API. Vitest + RTL for frontend. Happy path + one failure path minimum per endpoint." },
];

// ─── Task Types ────────────────────────────────────────────────────────────────
// Each task type exposes a different block set. Pattern: define once, render conditionally.
// Add new task types here — the component reads this config, no JSX changes needed.
export const TASK_TYPES = [
  {
    id: "refactor",
    label: "Refactor / Transform",
    description: "Existing system changes. Requires inventory + definition of done.",
    color: "#ffaa5a",
    extraBlocks: ["inventory", "dod"],
  },
  {
    id: "greenfield",
    label: "Greenfield Feature",
    description: "New capability added to existing system.",
    color: "#5affb4",
    extraBlocks: [],
  },
  {
    id: "extract",
    label: "Extract / Modularize",
    description: "Restructure without behavior change.",
    color: "#7a7aff",
    extraBlocks: ["inventory", "dod"],
  },
  {
    id: "debug",
    label: "Debug / Investigate",
    description: "Find and fix a problem.",
    color: "#ff6b6b",
    extraBlocks: [],
  },
];

// ─── Refactor-specific blocks ──────────────────────────────────────────────────
// Block 07 — Current State Inventory: the map the model needs before touching anything.
// Block 08 — Definition of Done: replaces "I'll know it when I see it" with a contract.
// These are shown only when task type includes them in extraBlocks.
export const REFACTOR_INVENTORY_FIELDS = [
  {
    id: "schema",
    label: "Existing Schema / Data Model",
    placeholder: "e.g. Users(id, email, created_at), Documents(id, user_id, content, embedding vector(1536)), Conversations(id, user_id, messages jsonb). pgvector extension. No graph relationships yet.",
    rows: 3,
  },
  {
    id: "affectedModules",
    label: "Affected Endpoints / Functions / Modules",
    placeholder: "e.g. /api/documents/* (5 endpoints), /api/search (vector similarity), background job: embeddings_worker.py. All touch SQLAlchemy session directly.",
    rows: 2,
  },
  {
    id: "callers",
    label: "Dependency Map — What Calls This",
    placeholder: "e.g. Frontend calls /api/documents/* via React Query hooks in /features/documents/. embeddings_worker called by Celery scheduler. No external consumers.",
    rows: 2,
  },
  {
    id: "fileLocations",
    label: "File / Module Locations",
    placeholder: "e.g. /app/models/document.py, /app/api/routers/documents.py, /app/services/document_service.py, /app/db/session.py",
    rows: 2,
  },
];

export const REFACTOR_DOD_FIELDS = [
  {
    id: "behavioralContract",
    label: "Behavioral Contract — What Must Work Identically",
    placeholder: "e.g. All existing API response shapes unchanged. /api/search returns same {results: [{id, score, content}]} format. Auth behavior identical. No new environment variables required.",
    rows: 3,
  },
  {
    id: "acceptanceCriteria",
    label: "Acceptance Criteria — How We Verify Done",
    placeholder: "e.g. All existing pytest tests pass. Manual smoke: create doc → search → returns doc. Neo4j Browser shows correct node/relationship structure. No SQLAlchemy imports remain in affected modules.",
    rows: 3,
  },
  {
    id: "rollbackCondition",
    label: "Rollback Condition",
    placeholder: "e.g. If any existing test fails or /api/search latency exceeds 500ms p95, revert to SQLAlchemy branch. Feature flag: USE_NEO4J=false falls back to Postgres.",
    rows: 2,
  },
];

// ─── MD Session File Parser ────────────────────────────────────────────────────
// Parses the structured .md produced by exportSessionMd() back into block/arch state.
// Keys on ## section headers — format is stable across sessions.
export function parseSessionMd(markdown) {
  const result = {
    blocks: { role: "", context: "", constraints: "", examples: "", task: "" },
    arch: { repo: "", apiContract: "", dataLayer: "", frontend: "", security: "", testing: "" },
    inventory: { schema: "", affectedModules: "", callers: "", fileLocations: "" },
    dod: { behavioralContract: "", acceptanceCriteria: "", rollbackCondition: "" },
  };
  if (!markdown || typeof markdown !== "string") return result;

  const lines = markdown.split("\n");
  let currentSection = null;
  let buffer = [];

  const flush = () => {
    const content = buffer.join("\n").trim();
    if (!currentSection || !content) return;

    const MAP = {
      "context & background":   (v) => { result.blocks.context     = v; },
      "constraints & rules":    (v) => { result.blocks.constraints = v; },
      "architecture: repo / folder structure": (v) => { result.arch.repo       = v; },
      "architecture: api contract patterns":   (v) => { result.arch.apiContract = v; },
      "architecture: data layer patterns":     (v) => { result.arch.dataLayer   = v; },
      "architecture: frontend patterns":       (v) => { result.arch.frontend    = v; },
      "architecture: security & auth":         (v) => { result.arch.security    = v; },
      "architecture: testing conventions":     (v) => { result.arch.testing     = v; },
      // Refactor-specific sections
      "inventory: existing schema / data model":          (v) => { result.inventory.schema          = v; },
      "inventory: affected endpoints / functions":        (v) => { result.inventory.affectedModules = v; },
      "inventory: dependency map":                        (v) => { result.inventory.callers         = v; },
      "inventory: file / module locations":               (v) => { result.inventory.fileLocations   = v; },
      "definition of done: behavioral contract":          (v) => { result.dod.behavioralContract    = v; },
      "definition of done: acceptance criteria":          (v) => { result.dod.acceptanceCriteria    = v; },
      "definition of done: rollback condition":           (v) => { result.dod.rollbackCondition     = v; },
      "what was built":   (v) => { result.blocks.context    += (result.blocks.context    ? "\n\n" : "") + "BUILT:\n" + v; },
      "what was learned": (v) => { result.blocks.constraints += (result.blocks.constraints ? "\n\n" : "") + "LEARNED:\n" + v; },
    };

    const handler = MAP[currentSection.toLowerCase()];
    if (handler) handler(content);
    buffer = [];
  };

  for (const line of lines) {
    if (line.startsWith("## ")) {
      flush();
      currentSection = line.replace(/^##\s+/, "").trim();
      buffer = [];
    } else if (line.startsWith("# ")) {
      flush();
      currentSection = null;
    } else if (currentSection) {
      // Strip leading list markers for cleaner block content
      buffer.push(line.replace(/^[-•]\s+/, ""));
    }
  }
  flush();
  return result;
}

// ─── End-of-Day MD Exporter ────────────────────────────────────────────────────
// Produces a structured .md that parseSessionMd() can reload tomorrow.
export function exportSessionMd({ blocks, arch, sessionNotes, inventory, dod, taskType }) {
  const now = new Date();
  const dateStr = now.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  const taskLabel = TASK_TYPES.find(t => t.id === taskType)?.label || "Greenfield Feature";
  const lines = [
    `# Connect the Dots — Session Summary`,
    `**Date:** ${dateStr}`,
    `**Task Type:** ${taskLabel}`,
    ``,
    `---`,
    ``,
    `## Context & Background`,
    blocks.context || "(none)",
    ``,
    `## Constraints & Rules`,
    blocks.constraints || "(none)",
    ``,
    `## Architecture: Repo / Folder Structure`,
    arch.repo || "(none)",
    ``,
    `## Architecture: API Contract Patterns`,
    arch.apiContract || "(none)",
    ``,
    `## Architecture: Data Layer Patterns`,
    arch.dataLayer || "(none)",
    ``,
    `## Architecture: Frontend Patterns`,
    arch.frontend || "(none)",
    ``,
    `## Architecture: Security & Auth`,
    arch.security || "(none)",
    ``,
    `## Architecture: Testing Conventions`,
    arch.testing || "(none)",
  ];

  // Include refactor sections only when populated
  if (inventory && Object.values(inventory).some(v => v)) {
    lines.push(``, `---`, ``, `## Inventory: Existing Schema / Data Model`, inventory.schema || "(none)");
    lines.push(``, `## Inventory: Affected Endpoints / Functions`, inventory.affectedModules || "(none)");
    lines.push(``, `## Inventory: Dependency Map`, inventory.callers || "(none)");
    lines.push(``, `## Inventory: File / Module Locations`, inventory.fileLocations || "(none)");
  }

  if (dod && Object.values(dod).some(v => v)) {
    lines.push(``, `---`, ``, `## Definition of Done: Behavioral Contract`, dod.behavioralContract || "(none)");
    lines.push(``, `## Definition of Done: Acceptance Criteria`, dod.acceptanceCriteria || "(none)");
    lines.push(``, `## Definition of Done: Rollback Condition`, dod.rollbackCondition || "(none)");
  }

  lines.push(
    ``, `---`, ``,
    `## What Was Built`, sessionNotes.built || "(none)",
    ``, `## What Was Learned`, sessionNotes.learned || "(none)",
    ``, `## Blockers`, sessionNotes.blockers || "(none)",
    ``, `---`,
    `*Generated by Prompt Formatter · Task type: ${taskLabel} · Load this file tomorrow to restore context.*`,
  );
  return lines.join("\n");
}

// ─── System Prompts ────────────────────────────────────────────────────────────
// Base prompt shared across all task types
const BASE_SYSTEM_PROMPT = `You are a senior software engineering prompt architect specializing in AI/ML systems for FinTech.

Your job: take the block specification provided and produce a single, complete, production-quality Claude Code instruction set a senior developer can paste directly into Claude Code.

Output rules:
- 400-600 words total
- Name specific libraries/patterns — never say "best practices"
- No markdown formatting, no encouragement, no filler
- Immediately usable as a Claude Code prompt`;

// Refactor/Transform adds CHANGE BOUNDARY and DEFINITION OF DONE output sections
const REFACTOR_SYSTEM_PROMPT = `${BASE_SYSTEM_PROMPT}

This is a REFACTOR / TRANSFORM task. Use this exact output format:

ROLE
[2-3 sentences. Domain expertise + coding standards. Emphasize: understand before changing.]

CONTEXT
[Current system state. Stack, what exists today. Be specific.]

ARCHITECTURE
[Active decisions: repo structure, API contract, data layer, frontend, security, testing. Only what was provided.]

CHANGE BOUNDARY
[Precise scope declaration. Format:
  IN SCOPE: [exactly what will change]
  OUT OF SCOPE: [what must not change — API contracts, response shapes, auth behavior, etc.]
  BLAST RADIUS: [list every file/module/caller that will be touched]
This section is non-negotiable for refactor tasks. The model must declare its boundary before writing code.]

CURRENT STATE INVENTORY
[Structured summary of what exists: schema, affected modules, dependency map, file locations. The model must read this before touching anything.]

CONSTRAINTS
[Numbered rules. Include: preserve existing API contracts, migration strategy if data moves, no behavior changes to callers, typed throughout.]

EXAMPLES
[2-3 examples of correct output for this specific refactor. Show before/after patterns where relevant.]

TASK
[Single paragraph. Direct imperative. State the transformation clearly: from X to Y. Include: phased approach if complexity warrants it.]

DEFINITION OF DONE
[Exact completion contract:
  BEHAVIORAL CONTRACT: what must work identically
  ACCEPTANCE CRITERIA: how to verify done — specific tests, smoke tests, checks
  ROLLBACK CONDITION: what triggers a revert and how]`;

// Greenfield — existing format
const GREENFIELD_SYSTEM_PROMPT = `${BASE_SYSTEM_PROMPT}

This is a GREENFIELD FEATURE task. Use this exact output format:

ROLE
[2-3 sentences. Domain expertise + coding standards.]

CONTEXT
[Current system state. Stack, what exists. Where this feature fits.]

ARCHITECTURE
[Active decisions that constrain this feature. Only what was provided.]

CONSTRAINTS
[Numbered rules. Typing, patterns, error handling, naming.]

EXAMPLES
[2-3 examples of correct output for this specific feature.]

TASK
[Single paragraph. Direct imperative. No preamble.]`;

// Placeholder prompts for future task types — system stays runnable
const EXTRACT_SYSTEM_PROMPT = REFACTOR_SYSTEM_PROMPT; // Same shape as refactor
const DEBUG_SYSTEM_PROMPT = GREENFIELD_SYSTEM_PROMPT;  // Simpler shape

export function getSystemPrompt(taskTypeId) {
  const MAP = {
    refactor:   REFACTOR_SYSTEM_PROMPT,
    greenfield: GREENFIELD_SYSTEM_PROMPT,
    extract:    EXTRACT_SYSTEM_PROMPT,
    debug:      DEBUG_SYSTEM_PROMPT,
  };
  return MAP[taskTypeId] ?? GREENFIELD_SYSTEM_PROMPT;
}

// ─── Build user message ────────────────────────────────────────────────────────
export function buildUserMessage(blocks, arch, taskTypeId, inventory, dod) {
  const archSection = Object.entries({
    "Repo/Folder Structure": arch.repo,
    "API Contract Patterns": arch.apiContract,
    "Data Layer Patterns": arch.dataLayer,
    "Frontend State & Components": arch.frontend,
    "Security & Auth": arch.security,
    "Testing Conventions": arch.testing,
  })
    .filter(([, v]) => v.trim())
    .map(([k, v]) => `  ${k}: ${v}`)
    .join("\n");

  const taskType = TASK_TYPES.find(t => t.id === taskTypeId);
  const needsRefactorBlocks = taskType?.extraBlocks?.includes("inventory");

  let refactorSection = "";
  if (needsRefactorBlocks && inventory) {
    const invLines = [
      inventory.schema         && `  Existing Schema/Data Model: ${inventory.schema}`,
      inventory.affectedModules && `  Affected Endpoints/Functions: ${inventory.affectedModules}`,
      inventory.callers         && `  Dependency Map (callers): ${inventory.callers}`,
      inventory.fileLocations   && `  File/Module Locations: ${inventory.fileLocations}`,
    ].filter(Boolean).join("\n");

    const dodLines = dod ? [
      dod.behavioralContract  && `  Behavioral Contract: ${dod.behavioralContract}`,
      dod.acceptanceCriteria  && `  Acceptance Criteria: ${dod.acceptanceCriteria}`,
      dod.rollbackCondition   && `  Rollback Condition: ${dod.rollbackCondition}`,
    ].filter(Boolean).join("\n") : "";

    refactorSection = `
BLOCK 7 — CURRENT STATE INVENTORY:
${invLines || "(not provided — model must request clarification before proceeding)"}

BLOCK 8 — DEFINITION OF DONE:
${dodLines || "(not provided — model must define completion criteria before writing code)"}`;
  }

  return `Build a Claude Code instruction set from these blocks.
Task Type: ${taskType?.label || "Greenfield Feature"}

BLOCK 1 — ROLE:
${blocks.role || "(not provided)"}

BLOCK 2 — CONTEXT:
${blocks.context || "(not provided)"}

BLOCK 3 — ARCHITECTURE & PATTERNS:
${archSection || "(not provided — omit ARCHITECTURE section from output)"}

BLOCK 4 — CONSTRAINTS:
${blocks.constraints || "(not provided — apply FinTech/production defaults)"}

BLOCK 5 — EXAMPLES:
${blocks.examples || "(not provided — generate 2 relevant examples from task)"}

BLOCK 6 — TASK:
${blocks.task || "(not provided)"}${refactorSection}

Produce the instruction set now.`;
}

// ─── Parse structured output ───────────────────────────────────────────────────
export function parseOutputBlocks(text) {
  // All possible output section headers across task types
  const sections = [
    "ROLE", "CONTEXT", "ARCHITECTURE", "CHANGE BOUNDARY",
    "CURRENT STATE INVENTORY", "CONSTRAINTS", "EXAMPLES", "TASK", "DEFINITION OF DONE",
  ];
  const result = [];
  let remaining = text;
  for (let i = 0; i < sections.length; i++) {
    const header = sections[i];
    const start = remaining.indexOf(header);
    if (start === -1) {
      result.push({ label: header, body: "" }); // absent section — preserve for callers
      continue;
    }
    const cs = start + header.length;
    // Find next present header
    let end = remaining.length;
    for (let j = i + 1; j < sections.length; j++) {
      const ni = remaining.indexOf(sections[j], cs);
      if (ni !== -1 && ni < end) { end = ni; break; }
    }
    const body = remaining.slice(cs, end).trim();
    result.push({ label: header, body });
    remaining = remaining.slice(end);
  }
  return result;
}

// ─── Styles ────────────────────────────────────────────────────────────────────
const STYLES = `
  @import url('https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@300;400;500&display=swap');
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #0a0a0a; }

  .app {
    min-height: 100vh; background: #0d0d0d; color: #e8e8e8;
    font-family: 'IBM Plex Sans', sans-serif;
    display: grid; grid-template-columns: 480px 1fr;
  }

  /* ── Left panel ── */
  .panel {
    padding: 24px 22px 48px; border-right: 1px solid #1a1a1a;
    display: flex; flex-direction: column; overflow-y: auto; max-height: 100vh;
  }
  .logo { font-family: 'IBM Plex Mono', monospace; font-size: 10px; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; color: #5affb4; margin-bottom: 3px; }
  .tagline { font-size: 11px; color: #333; font-weight: 300; margin-bottom: 20px; }

  /* Security */
  .security-banner { background: #0c160f; border: 1px solid #1a3022; border-radius: 3px; padding: 8px 11px; margin-bottom: 14px; display: flex; gap: 8px; }
  .s-icon { color: #3a7a54; font-size: 10px; flex-shrink: 0; margin-top: 1px; }
  .security-banner p { font-size: 9px; color: #3a5a46; line-height: 1.5; font-family: 'IBM Plex Mono', monospace; }
  .security-banner strong { color: #5affb4; }

  .key-field { margin-bottom: 12px; }
  .key-field label { display: block; font-family: 'IBM Plex Mono', monospace; font-size: 9px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: #444; margin-bottom: 5px; }
  .key-field input { width: 100%; background: #0f0f0f; border: 1px solid #1e1e1e; color: #e8e8e8; font-family: 'IBM Plex Mono', monospace; font-size: 11px; padding: 8px 10px; border-radius: 3px; outline: none; transition: border-color 0.15s; }
  .key-field input:focus { border-color: #5affb4; }
  .key-field input::placeholder { color: #252525; }
  .key-status { margin-top: 4px; font-size: 9px; font-family: 'IBM Plex Mono', monospace; }
  .key-status.valid { color: #5affb4; } .key-status.invalid { color: #ff6b6b; }

  .divider { border: none; border-top: 1px solid #161616; margin: 12px 0; }

  /* ── Task Type Selector ── */
  .task-type-section { margin-bottom: 14px; }
  .task-type-label { font-family: 'IBM Plex Mono', monospace; font-size: 9px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: #444; margin-bottom: 8px; display: block; }
  .task-type-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; }
  .task-type-btn {
    background: #0a0a0a; border: 1px solid #1a1a1a; border-radius: 3px;
    padding: 8px 10px; cursor: pointer; transition: all 0.15s; text-align: left;
  }
  .task-type-btn:hover { border-color: #2e2e2e; background: #0f0f0f; }
  .task-type-btn.active { border-color: var(--type-color); }
  .task-type-btn.active .tt-name { color: var(--type-color); }
  .tt-name { font-family: 'IBM Plex Mono', monospace; font-size: 9px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: #3a3a3a; margin-bottom: 2px; transition: color 0.15s; }
  .tt-desc { font-size: 9px; color: #222; line-height: 1.3; }
  .task-type-btn.active .tt-desc { color: #3a3a3a; }

  /* ── Refactor blocks ── */
  .block.refactor-block { border-color: #2a1e0e; }
  .block.refactor-block:focus-within { border-color: #4a3010; }
  .block.refactor-block .block-header { background: #100c06; }
  .block.refactor-block .block-num { color: #ffaa5a; }
  .refactor-sub-grid { background: #0a0804; border-top: 1px solid #1e1408; padding: 8px 10px; display: grid; gap: 6px; }
  .refactor-sub { display: flex; flex-direction: column; gap: 3px; }
  .refactor-sub-label { font-family: 'IBM Plex Mono', monospace; font-size: 8px; font-weight: 600; letter-spacing: 0.1em; text-transform: uppercase; color: #4a3a20; }
  .refactor-sub textarea { background: #0c0906; border: 1px solid #2a1e0e; color: #c8b898; font-family: 'IBM Plex Sans', sans-serif; font-size: 11px; font-weight: 300; padding: 6px 9px; border-radius: 2px; outline: none; transition: border-color 0.15s; width: 100%; line-height: 1.5; resize: vertical; }
  .refactor-sub textarea:focus { border-color: #ffaa5a; }
  .refactor-sub textarea::placeholder { color: #1e1408; }
  .refactor-appears { animation: fadeSlideIn 0.2s ease; }
  @keyframes fadeSlideIn { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: translateY(0); } }
  .out-block-header.refactor-inv { color: #ffaa5a; }
  .out-block-header.refactor-dod { color: #e8904a; }
  .out-block-header.refactor-boundary { color: #ff6b6b; }

  /* ── Session memory zone ── */
  .memory-zone {
    border: 1px dashed #1e1e1e; border-radius: 4px; padding: 12px 14px;
    margin-bottom: 14px; transition: border-color 0.2s, background 0.2s; cursor: pointer;
  }
  .memory-zone:hover, .memory-zone.drag-over { border-color: #5affb4; background: #0c160f; }
  .memory-zone.loaded { border-color: #2a4a38; border-style: solid; background: #0a130d; }
  .mz-header { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
  .mz-icon { font-size: 11px; color: #3a7a54; }
  .mz-title { font-family: 'IBM Plex Mono', monospace; font-size: 9px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: #4a8a64; }
  .mz-badge { font-family: 'IBM Plex Mono', monospace; font-size: 8px; color: #5affb4; background: #0f2a1a; border: 1px solid #1a3a28; border-radius: 2px; padding: 2px 5px; margin-left: auto; }
  .mz-desc { font-size: 10px; color: #2e2e2e; line-height: 1.4; }
  .mz-file { font-family: 'IBM Plex Mono', monospace; font-size: 9px; color: #5affb4; margin-top: 4px; }
  .mz-clear { background: transparent; border: none; color: #3a3a3a; font-size: 9px; cursor: pointer; margin-left: auto; font-family: 'IBM Plex Mono', monospace; text-decoration: underline; }
  .mz-clear:hover { color: #ff6b6b; }

  /* ── Blocks ── */
  .block { margin-bottom: 8px; border: 1px solid #1a1a1a; border-radius: 4px; overflow: hidden; transition: border-color 0.15s; }
  .block:focus-within { border-color: #2e2e2e; }
  .block-header { display: flex; align-items: flex-start; gap: 10px; padding: 8px 12px 6px; background: #0f0f0f; }
  .block-num { font-family: 'IBM Plex Mono', monospace; font-size: 9px; font-weight: 600; color: #5affb4; flex-shrink: 0; margin-top: 2px; }
  .block-meta { flex: 1; min-width: 0; }
  .block-label { font-family: 'IBM Plex Mono', monospace; font-size: 10px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; color: #c8c8c8; margin-bottom: 2px; }
  .block-label .req { color: #ff6b6b; font-size: 9px; margin-left: 3px; }
  .block-desc { font-size: 10px; color: #333; font-weight: 300; line-height: 1.4; }
  .block textarea { width: 100%; background: #0a0a0a; border: none; border-top: 1px solid #161616; color: #d8d8d8; font-family: 'IBM Plex Sans', sans-serif; font-size: 12px; font-weight: 300; padding: 9px 12px; outline: none; resize: vertical; line-height: 1.6; display: block; }
  .block textarea::placeholder { color: #1e1e1e; }
  .block textarea:focus { background: #0c0c0c; }
  .block.arch-block { border-color: #1e1e2e; }
  .block.arch-block:focus-within { border-color: #2e2e4e; }
  .block.arch-block .block-header { background: #0d0d14; }
  .block.arch-block .block-num { color: #7a7aff; }
  .arch-sub-grid { background: #080810; border-top: 1px solid #141420; padding: 8px 10px; display: grid; gap: 6px; }
  .arch-sub { display: flex; flex-direction: column; gap: 3px; }
  .arch-sub-label { font-family: 'IBM Plex Mono', monospace; font-size: 8px; font-weight: 600; letter-spacing: 0.1em; text-transform: uppercase; color: #3a3a5a; }
  .arch-sub input { background: #0a0a14; border: 1px solid #1a1a2e; color: #b8b8d8; font-family: 'IBM Plex Sans', sans-serif; font-size: 11px; font-weight: 300; padding: 6px 9px; border-radius: 2px; outline: none; transition: border-color 0.15s; width: 100%; }
  .arch-sub input:focus { border-color: #7a7aff; }
  .arch-sub input::placeholder { color: #1e1e2e; }

  /* ── End-of-day export ── */
  .eod-section { margin-top: 12px; border: 1px solid #1a1a1a; border-radius: 4px; overflow: hidden; }
  .eod-header { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: #0f0f0f; cursor: pointer; }
  .eod-icon { font-size: 10px; color: #888; }
  .eod-title { font-family: 'IBM Plex Mono', monospace; font-size: 9px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: #666; }
  .eod-chevron { margin-left: auto; font-size: 9px; color: #333; transition: transform 0.2s; }
  .eod-chevron.open { transform: rotate(180deg); }
  .eod-body { background: #080808; border-top: 1px solid #141414; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
  .eod-field label { display: block; font-family: 'IBM Plex Mono', monospace; font-size: 8px; font-weight: 600; letter-spacing: 0.1em; text-transform: uppercase; color: #444; margin-bottom: 4px; }
  .eod-field textarea { width: 100%; background: #0a0a0a; border: 1px solid #1a1a1a; color: #c8c8c8; font-family: 'IBM Plex Sans', sans-serif; font-size: 11px; font-weight: 300; padding: 8px 10px; border-radius: 2px; outline: none; resize: vertical; line-height: 1.5; }
  .eod-field textarea:focus { border-color: #555; }
  .eod-field textarea::placeholder { color: #222; }
  .eod-export-btn { width: 100%; background: transparent; border: 1px solid #2a2a2a; color: #666; font-family: 'IBM Plex Mono', monospace; font-size: 9px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; padding: 9px; border-radius: 2px; cursor: pointer; transition: all 0.15s; }
  .eod-export-btn:hover { border-color: #5affb4; color: #5affb4; }
  .eod-export-btn:disabled { border-color: #1a1a1a; color: #2a2a2a; cursor: not-allowed; }

  /* ── Generate button ── */
  .generate-btn { width: 100%; background: #5affb4; color: #040a07; border: none; font-family: 'IBM Plex Mono', monospace; font-size: 10px; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; padding: 13px; border-radius: 3px; cursor: pointer; transition: background 0.15s, transform 0.1s; margin-top: 10px; }
  .generate-btn:hover { background: #7affca; }
  .generate-btn:active { transform: scale(0.99); }
  .generate-btn:disabled { background: #141414; color: #2a2a2a; cursor: not-allowed; transform: none; }

  /* ── Right panel ── */
  .right { display: grid; grid-template-rows: 1fr auto; min-height: 100vh; overflow: hidden; }
  .output-panel { padding: 28px 28px 20px; display: flex; flex-direction: column; overflow: hidden; }
  .output-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
  .output-label { font-family: 'IBM Plex Mono', monospace; font-size: 10px; font-weight: 600; letter-spacing: 0.14em; text-transform: uppercase; color: #5affb4; }
  .output-actions { display: flex; gap: 6px; }
  .ghost-btn { background: transparent; border: 1px solid #1e1e1e; color: #444; font-family: 'IBM Plex Mono', monospace; font-size: 9px; letter-spacing: 0.08em; text-transform: uppercase; padding: 5px 10px; border-radius: 2px; cursor: pointer; transition: all 0.15s; }
  .ghost-btn:hover { border-color: #5affb4; color: #5affb4; }
  .ghost-btn.on { border-color: #5affb4; color: #5affb4; }

  .output-box { flex: 1; background: #080808; border: 1px solid #161616; border-radius: 3px; padding: 20px 22px; font-family: 'IBM Plex Mono', monospace; font-size: 12px; line-height: 1.85; color: #c0c0c0; white-space: pre-wrap; overflow-y: auto; }
  .rendered-output { display: flex; flex-direction: column; gap: 22px; }
  .out-block-header { font-family: 'IBM Plex Mono', monospace; font-size: 9px; font-weight: 600; letter-spacing: 0.14em; text-transform: uppercase; color: #5affb4; margin-bottom: 8px; display: flex; align-items: center; gap: 10px; }
  .out-block-header.arch { color: #7a7aff; }
  .out-block-header::after { content: ''; flex: 1; height: 1px; background: #1a1a1a; }
  .out-block-body { font-size: 12px; color: #b8b8b8; line-height: 1.85; white-space: pre-wrap; }
  .placeholder { color: #222; font-size: 12px; line-height: 1.85; }

  /* Context inspector */
  .context-inspector { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; }
  .ctx-block { border: 1px solid #161616; border-radius: 3px; overflow: hidden; }
  .ctx-block-label { font-family: 'IBM Plex Mono', monospace; font-size: 9px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: #5affb4; background: #0a0a0a; padding: 6px 12px; border-bottom: 1px solid #161616; }
  .ctx-block pre { padding: 10px 12px; font-family: 'IBM Plex Mono', monospace; font-size: 10px; line-height: 1.65; color: #4a4a4a; white-space: pre-wrap; background: #080808; }

  /* Obs bar */
  .obs-bar { border-top: 1px solid #161616; background: #080808; padding: 0 28px; }
  .obs-tabs { display: flex; border-bottom: 1px solid #161616; }
  .obs-tab { background: transparent; border: none; border-bottom: 2px solid transparent; color: #2e2e2e; font-family: 'IBM Plex Mono', monospace; font-size: 9px; letter-spacing: 0.1em; text-transform: uppercase; padding: 9px 14px; cursor: pointer; transition: all 0.15s; margin-bottom: -1px; }
  .obs-tab:hover { color: #555; }
  .obs-tab.active { color: #5affb4; border-bottom-color: #5affb4; }
  .obs-content { padding: 14px 0; min-height: 80px; max-height: 160px; overflow-y: auto; }
  .metrics-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 20px; }
  .m-label { font-family: 'IBM Plex Mono', monospace; font-size: 9px; letter-spacing: 0.1em; text-transform: uppercase; color: #2e2e2e; margin-bottom: 4px; }
  .m-value { font-family: 'IBM Plex Mono', monospace; font-size: 22px; font-weight: 600; color: #e8e8e8; line-height: 1; }
  .m-value.green { color: #5affb4; } .m-value.red { color: #ff6b6b; }
  .m-sub { font-family: 'IBM Plex Mono', monospace; font-size: 9px; color: #2e2e2e; margin-top: 3px; }
  .history-list { display: flex; flex-direction: column; gap: 4px; }
  .history-item { display: grid; grid-template-columns: 80px 1fr 70px 60px 50px; gap: 12px; align-items: center; padding: 6px 10px; background: #0c0c0c; border: 1px solid #141414; border-radius: 2px; }
  .h-time { font-family: 'IBM Plex Mono', monospace; font-size: 9px; color: #2e2e2e; }
  .h-purpose { font-size: 10px; color: #555; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .h-latency, .h-tokens { font-family: 'IBM Plex Mono', monospace; font-size: 9px; color: #3a3a3a; text-align: right; }
  .h-status { font-family: 'IBM Plex Mono', monospace; font-size: 9px; text-align: right; }
  .h-status.ok { color: #5affb4; } .h-status.err { color: #ff6b6b; }
  .empty-obs { font-family: 'IBM Plex Mono', monospace; font-size: 10px; color: #1e1e1e; }


  /* ── Supabase connection panel ── */
  .conn-panel { margin-bottom: 14px; border: 1px solid #1a1a1a; border-radius: 4px; overflow: hidden; }
  .conn-header { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: #0f0f0f; cursor: pointer; }
  .conn-title { font-family: 'IBM Plex Mono', monospace; font-size: 9px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: #555; }
  .conn-status { margin-left: auto; display: flex; align-items: center; gap: 5px; font-family: 'IBM Plex Mono', monospace; font-size: 9px; }
  .conn-dot { width: 6px; height: 6px; border-radius: 50%; background: #2a2a2a; flex-shrink: 0; }
  .conn-dot.connected { background: #5affb4; box-shadow: 0 0 4px #5affb440; }
  .conn-dot.error { background: #ff6b6b; }
  .conn-dot.loading { background: #ffaa5a; animation: pulse 1s infinite; }
  @keyframes pulse { 0%,100%{opacity:.4} 50%{opacity:1} }
  .conn-body { background: #080808; border-top: 1px solid #141414; padding: 10px 12px; display: flex; flex-direction: column; gap: 7px; }
  .conn-field label { display: block; font-family: 'IBM Plex Mono', monospace; font-size: 8px; font-weight: 600; letter-spacing: 0.1em; text-transform: uppercase; color: #3a3a3a; margin-bottom: 4px; }
  .conn-field input { width: 100%; background: #0a0a0a; border: 1px solid #1a1a1a; color: #c8c8c8; font-family: 'IBM Plex Mono', monospace; font-size: 10px; padding: 7px 9px; border-radius: 2px; outline: none; transition: border-color 0.15s; }
  .conn-field input:focus { border-color: #5affb4; }
  .conn-field input::placeholder { color: #252525; }
  .conn-test-btn { background: transparent; border: 1px solid #1e1e1e; color: #444; font-family: 'IBM Plex Mono', monospace; font-size: 9px; letter-spacing: 0.08em; text-transform: uppercase; padding: 6px; border-radius: 2px; cursor: pointer; transition: all 0.15s; width: 100%; }
  .conn-test-btn:hover { border-color: #5affb4; color: #5affb4; }
  .conn-err { font-family: 'IBM Plex Mono', monospace; font-size: 9px; color: #ff6b6b; margin-top: 2px; }

  /* ── Project bar ── */
  .project-bar { margin-bottom: 14px; }
  .project-bar-header { display: flex; align-items: center; gap: 6px; margin-bottom: 7px; }
  .project-bar-label { font-family: 'IBM Plex Mono', monospace; font-size: 9px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: #444; }
  .project-bar-actions { margin-left: auto; display: flex; gap: 4px; }
  .pbar-btn { background: transparent; border: 1px solid #1a1a1a; color: #3a3a3a; font-family: 'IBM Plex Mono', monospace; font-size: 8px; letter-spacing: 0.08em; text-transform: uppercase; padding: 4px 8px; border-radius: 2px; cursor: pointer; transition: all 0.15s; }
  .pbar-btn:hover { border-color: #5affb4; color: #5affb4; }
  .pbar-btn:disabled { border-color: #141414; color: #222; cursor: not-allowed; }
  .pbar-btn.danger:hover { border-color: #ff6b6b; color: #ff6b6b; }
  .pbar-btn.save-btn.dirty { border-color: #ffaa5a; color: #ffaa5a; }
  .pbar-btn.save-btn.saved { border-color: #5affb4; color: #5affb4; }

  .project-list { display: flex; flex-direction: column; gap: 3px; }
  .project-item {
    display: flex; align-items: center; gap: 8px;
    padding: 7px 10px; border: 1px solid #141414; border-radius: 3px;
    background: #090909; cursor: pointer; transition: all 0.15s;
  }
  .project-item:hover { border-color: #2a2a2a; background: #0e0e0e; }
  .project-item.active { border-color: #5affb4; background: #0a140d; }
  .project-item-name { font-family: 'IBM Plex Mono', monospace; font-size: 10px; color: #888; flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .project-item.active .project-item-name { color: #5affb4; }
  .project-item-name-input { font-family: 'IBM Plex Mono', monospace; font-size: 10px; color: #5affb4; background: transparent; border: none; border-bottom: 1px solid #5affb4; outline: none; flex: 1; min-width: 0; padding: 0; }
  .project-item-meta { font-family: 'IBM Plex Mono', monospace; font-size: 8px; color: #2a2a2a; white-space: nowrap; flex-shrink: 0; }
  .project-item-actions { display: flex; gap: 3px; opacity: 0; transition: opacity 0.15s; flex-shrink: 0; }
  .project-item:hover .project-item-actions { opacity: 1; }
  .proj-action { background: transparent; border: none; color: #333; font-size: 9px; cursor: pointer; padding: 2px 4px; border-radius: 2px; transition: color 0.15s; font-family: 'IBM Plex Mono', monospace; }
  .proj-action:hover { color: #888; }
  .proj-action.del:hover { color: #ff6b6b; }
  .proj-action.clone:hover { color: #7a7aff; }
  .project-item-cloned { font-size: 8px; color: #3a3a5a; font-family: 'IBM Plex Mono', monospace; background: #0d0d14; border: 1px solid #1a1a2e; border-radius: 2px; padding: 1px 5px; flex-shrink: 0; }
  .proj-save-indicator { font-family: 'IBM Plex Mono', monospace; font-size: 9px; color: #3a3a3a; margin-left: 4px; }
  .proj-save-indicator.saving { color: #ffaa5a; animation: pulse 1s infinite; }
  .proj-save-indicator.saved { color: #5affb4; }
  .no-projects { font-family: 'IBM Plex Mono', monospace; font-size: 10px; color: #2a2a2a; padding: 8px 0; }

    .loading-dots span { animation: blink 1.2s infinite; color: #5affb4; }
  .loading-dots span:nth-child(2) { animation-delay: 0.2s; }
  .loading-dots span:nth-child(3) { animation-delay: 0.4s; }
  @keyframes blink { 0%,80%,100%{opacity:.15} 40%{opacity:1} }
`;

// ─── Component ─────────────────────────────────────────────────────────────────
// ─── useDebounce ──────────────────────────────────────────────────────────────
function useDebounce(value, delay) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return debounced;
}

// ─── useProjects ───────────────────────────────────────────────────────────────
// Encapsulates all Supabase project operations.
// Returns stable references so callers don't need to know about the DB.
function useProjects(supabase) {
  const [projects, setProjects] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    if (!supabase) return;
    setLoading(true);
    try {
      const rows = await supabase.listProjects();
      setProjects(rows);
      setError(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [supabase]);

  useEffect(() => { load(); }, [load]);

  const create = useCallback(async (name) => {
    if (!supabase) return null;
    try {
      const p = await supabase.createProject({ name });
      await load();
      return p;
    } catch (e) { setError(e.message); return null; }
  }, [supabase, load]);

  const rename = useCallback(async (id, name) => {
    if (!supabase) return;
    try {
      await supabase.updateProject(id, { name });
      setProjects(ps => ps.map(p => p.id === id ? { ...p, name } : p));
    } catch (e) { setError(e.message); }
  }, [supabase]);

  const remove = useCallback(async (id) => {
    if (!supabase) return;
    try {
      await supabase.deleteProject(id);
      setProjects(ps => ps.filter(p => p.id !== id));
    } catch (e) { setError(e.message); }
  }, [supabase]);

  const clone = useCallback(async (id, sourceName) => {
    if (!supabase) return null;
    try {
      const p = await supabase.cloneProject(id, `Copy of ${sourceName}`);
      await load();
      return p;
    } catch (e) { setError(e.message); return null; }
  }, [supabase, load]);

  const saveBlocks = useCallback(async (projectId, blockMap) => {
    if (!supabase || !projectId) return;
    try {
      await supabase.saveBlocks(projectId, blockMap);
      // Touch updated_at
      await supabase.updateProject(projectId, { updated_at: new Date().toISOString() });
      setProjects(ps => ps.map(p => p.id === projectId ? { ...p, updated_at: new Date().toISOString() } : p));
    } catch (e) { setError(e.message); throw e; } // re-throw so saveToProject can detect failure
  }, [supabase]);

  const loadBlocks = useCallback(async (projectId) => {
    if (!supabase || !projectId) return null;
    try {
      return await supabase.loadBlocks(projectId);
    } catch (e) { setError(e.message); return null; }
  }, [supabase]);

  return { projects, loading, error, create, rename, remove, clone, saveBlocks, loadBlocks, reload: load };
}

export default function PromptFormatter() {
  // ── Supabase connection state ──
  const [supabaseUrl, setSupabaseUrl] = useState("");
  const [supabaseAnonKey, setSupabaseAnonKey] = useState("");
  const [connOpen, setConnOpen] = useState(true);
  const [connStatus, setConnStatus] = useState("idle"); // idle | loading | connected | error
  const [connError, setConnError] = useState(null);

  const supabase = useMemo(() => {
    if (!supabaseUrl || !supabaseAnonKey) return null;
    const urlValid = validateSupabaseUrl(supabaseUrl);
    if (!urlValid.valid) return null;
    return createSupabaseClient(supabaseUrl, supabaseAnonKey);
  }, [supabaseUrl, supabaseAnonKey]);

  const { projects, loading: projectsLoading, error: projectsError,
    create: createProject, rename: renameProject, remove: removeProject,
    clone: cloneProject, saveBlocks, loadBlocks, reload: reloadProjects,
  } = useProjects(FEATURES.PROJECTS ? supabase : null);

  // ── Project state ──
  const [activeProjectId, setActiveProjectId] = useState(null);
  const [pendingProjectId, setPendingProjectId] = useState(null); // deferred switch after create/clone
  const [renamingId, setRenamingId] = useState(null);
  const [renameValue, setRenameValue] = useState("");
  const [saveStatus, setSaveStatus] = useState("idle"); // idle | saving | saved

  const [apiKey, setApiKey] = useState("");
  const [taskType, setTaskType] = useState("greenfield");
  const [blocks, setBlocks] = useState({ role: "", context: "", constraints: "", examples: "", task: "" });
  const [arch, setArch] = useState({ repo: "", apiContract: "", dataLayer: "", frontend: "", security: "", testing: "" });
  const [inventory, setInventory] = useState({ schema: "", affectedModules: "", callers: "", fileLocations: "" });
  const [dod, setDod] = useState({ behavioralContract: "", acceptanceCriteria: "", rollbackCondition: "" });
  const [sessionNotes, setSessionNotes] = useState({ built: "", learned: "", blockers: "" });
  const [eodOpen, setEodOpen] = useState(false);

  const [loadedFile, setLoadedFile] = useState(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef(null);

  const [output, setOutput] = useState("");
  const [parsedBlocks, setParsedBlocks] = useState([]);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [viewMode, setViewMode] = useState("rendered");
  const [obsTab, setObsTab] = useState("metrics");
  const [lastContext, setLastContext] = useState(null);
  const [metrics, setMetrics] = useState({ totalRequests: 0, totalErrors: 0, lastLatencyMs: null, lastInputTokens: null, lastOutputTokens: null });
  const [history, setHistory] = useState([]);

  const updateBlock = useCallback((id, val) => setBlocks(b => ({ ...b, [id]: val })), []);
  const updateArch = useCallback((id, val) => setArch(a => ({ ...a, [id]: val })), []);
  const updateInventory = useCallback((id, val) => setInventory(v => ({ ...v, [id]: val })), []);
  const updateDod = useCallback((id, val) => setDod(d => ({ ...d, [id]: val })), []);
  const updateNote = useCallback((id, val) => setSessionNotes(n => ({ ...n, [id]: val })), []);

  // ── Supabase connection test ──
  const testConnection = useCallback(async () => {
    if (!supabase) { setConnStatus("error"); setConnError("Enter URL and key first"); return; }
    setConnStatus("loading");
    setConnError(null);
    try {
      await supabase.listProjects();
      setConnStatus("connected");
      setConnOpen(false);
    } catch (e) {
      setConnStatus("error");
      setConnError(e.message);
    }
  }, [supabase]);

  // ── Build block map from current state (persistent blocks only) ──
  const buildPersistentBlockMap = useCallback(() => {
    const map = {};
    PERSISTENT_BLOCK_IDS.forEach(id => { map[id] = blocks[id] || ""; });
    PERSISTENT_ARCH_IDS.forEach(id => { map[`arch_${id}`] = arch[id] || ""; });
    return map;
  }, [blocks, arch]);

  // ── Save current blocks to active project ──
  const saveToProject = useCallback(async () => {
    if (!activeProjectId || !FEATURES.PROJECTS) return;
    setSaveStatus("saving");
    try {
      await saveBlocks(activeProjectId, buildPersistentBlockMap());
      setSaveStatus("saved");
      setTimeout(() => setSaveStatus("idle"), 2000);
      emitTelemetry("project.saved", { projectId: activeProjectId });
    } catch {
      setSaveStatus("idle");
    }
  }, [activeProjectId, saveBlocks, buildPersistentBlockMap]);

  // ── Load project blocks into form state ──
  const switchToProject = useCallback(async (projectId) => {
    const project = projects.find(p => p.id === projectId);
    if (!project) return;
    setActiveProjectId(projectId);
    // Set task type from project
    setTaskType(project.task_type || "greenfield");
    // Load persistent blocks
    const rows = await loadBlocks(projectId);
    if (rows) {
      const blockMap = Object.fromEntries(rows.map(r => [r.block_id, r.content]));
      // Apply persistent blocks, clear per-task blocks
      setBlocks(b => ({
        ...b,
        role:        blockMap.role        ?? b.role,
        context:     blockMap.context     ?? b.context,
        constraints: blockMap.constraints ?? b.constraints,
        // per-task: cleared
        examples: "",
        task: "",
      }));
      setArch({
        repo:        blockMap.arch_repo         || "",
        apiContract: blockMap.arch_apiContract   || "",
        dataLayer:   blockMap.arch_dataLayer     || "",
        frontend:    blockMap.arch_frontend      || "",
        security:    blockMap.arch_security      || "",
        testing:     blockMap.arch_testing       || "",
      });
      // Clear per-task blocks
      setInventory({ schema: "", affectedModules: "", callers: "", fileLocations: "" });
      setDod({ behavioralContract: "", acceptanceCriteria: "", rollbackCondition: "" });
    }
    emitTelemetry("project.switched", { projectId });
  }, [projects, loadBlocks]);

  // ── Auto-set first project on load ──
  useEffect(() => {
    if (projects.length > 0 && !activeProjectId) {
      switchToProject(projects[0].id);
    }
  }, [projects, activeProjectId, switchToProject]);

  // ── Deferred project switch — fires once projects state contains the new/cloned project ──
  useEffect(() => {
    if (pendingProjectId && projects.find(p => p.id === pendingProjectId)) {
      switchToProject(pendingProjectId);
      setPendingProjectId(null);
    }
  }, [projects, pendingProjectId, switchToProject]);

  // ── Handle create project ──
  const handleCreateProject = useCallback(async () => {
    const name = `New Project ${projects.length + 1}`;
    const p = await createProject(name);
    if (p) {
      setRenamingId(p.id);
      setRenameValue(p.name);
      setPendingProjectId(p.id); // deferred — projects state not yet updated
    }
  }, [createProject, projects.length]);

  // ── Handle clone project ──
  const handleCloneProject = useCallback(async (id) => {
    const source = projects.find(p => p.id === id);
    if (!source) return;
    const p = await cloneProject(id, source.name);
    if (p) setPendingProjectId(p.id); // deferred — same race condition as create
  }, [projects, cloneProject]);

  // ── Handle rename submit ──
  const handleRenameSubmit = useCallback(async () => {
    if (!renamingId || !renameValue.trim()) { setRenamingId(null); return; }
    await renameProject(renamingId, renameValue.trim());
    setRenamingId(null);
  }, [renamingId, renameValue, renameProject]);

  // ── Format relative time ──
  const relativeTime = useCallback((ts) => {
    if (!ts) return "";
    const diff = Date.now() - new Date(ts).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  }, []);

  const keyValidation = FEATURES.SECURITY ? validateApiKey(apiKey) : { valid: true };
  const canSubmit = !loading && blocks.role.trim() && blocks.context.trim() && blocks.task.trim()
    && (!FEATURES.SECURITY || keyValidation.valid);

  // ── File loading ──
  const loadMdFile = useCallback((file) => {
    if (!file || !file.name.endsWith(".md")) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      const text = e.target?.result;
      if (typeof text !== "string") return;
      const parsed = parseSessionMd(text);
      setBlocks(b => ({
        ...b,
        context:     parsed.blocks.context     || b.context,
        constraints: parsed.blocks.constraints || b.constraints,
      }));
      setArch(parsed.arch);
      if (parsed.inventory) setInventory(parsed.inventory);
      if (parsed.dod) setDod(parsed.dod);
      // Restore task type if inventory/dod present — was a refactor/extract session
      if (Object.values(parsed.inventory || {}).some(v => v)) setTaskType("refactor");
      setLoadedFile(file.name);
      emitTelemetry("session.loaded", { file: file.name });
    };
    reader.readAsText(file);
  }, []);

  const handleDrop = useCallback((e) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) loadMdFile(file);
  }, [loadMdFile]);

  const handleFileInput = useCallback((e) => {
    const file = e.target.files?.[0];
    if (file) loadMdFile(file);
  }, [loadMdFile]);

  const clearSession = useCallback(() => {
    setLoadedFile(null);
    setArch({ repo: "", apiContract: "", dataLayer: "", frontend: "", security: "", testing: "" });
    if (fileInputRef.current) fileInputRef.current.value = "";
  }, []);

  // ── End-of-day export ──
  const handleExport = useCallback(() => {
    const md = exportSessionMd({ blocks, arch, sessionNotes, inventory, dod, taskType });
    const date = new Date().toISOString().slice(0, 10);
    const blob = new Blob([md], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `connect-the-dots-${date}.md`;
    a.click();
    URL.revokeObjectURL(url);
    emitTelemetry("session.exported", { date, taskType });
  }, [blocks, arch, sessionNotes, inventory, dod, taskType]);

  // ── API call ──
  const generate = async () => {
    setLoading(true);
    setOutput("");
    setParsedBlocks([]);
    // Auto-save persistent blocks on generate
    if (FEATURES.PROJECTS && activeProjectId) saveToProject();

    const sb = FEATURES.SECURITY
      ? Object.fromEntries(Object.entries(blocks).map(([k, v]) => [k, sanitizeInput(v)]))
      : { ...blocks };
    const sa = FEATURES.SECURITY
      ? Object.fromEntries(Object.entries(arch).map(([k, v]) => [k, sanitizeInput(v)]))
      : { ...arch };
    const si = FEATURES.SECURITY
      ? Object.fromEntries(Object.entries(inventory).map(([k, v]) => [k, sanitizeInput(v)]))
      : { ...inventory };
    const sd = FEATURES.SECURITY
      ? Object.fromEntries(Object.entries(dod).map(([k, v]) => [k, sanitizeInput(v)]))
      : { ...dod };

    const systemPrompt = getSystemPrompt(taskType);
    const userMsg = buildUserMessage(sb, sa, taskType, si, sd);
    const ctx = { system: systemPrompt, userBlocks: sb, userArch: sa, userInventory: si, userDod: sd, taskType, model: MODEL, max_tokens: MAX_TOKENS };
    setLastContext(ctx);
    emitTelemetry("request.start", { model: MODEL, taskType, task: sb.task.slice(0, 80) });
    const t0 = performance.now();

    try {
      const res = await fetch(API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(FEATURES.SECURITY && apiKey ? { "x-api-key": apiKey } : {}),
        },
        body: JSON.stringify({ model: MODEL, max_tokens: MAX_TOKENS, system: systemPrompt, messages: [{ role: "user", content: userMsg }] }),
      });

      const latencyMs = Math.round(performance.now() - t0);
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);

      const text = data.content?.map(b => b.text || "").join("") || "";
      const inputTokens = data.usage?.input_tokens ?? null;
      const outputTokens = data.usage?.output_tokens ?? null;

      setOutput(text);
      setParsedBlocks(parseOutputBlocks(text));
      setViewMode("rendered");
      setMetrics(m => ({ ...m, totalRequests: m.totalRequests + 1, lastLatencyMs: latencyMs, lastInputTokens: inputTokens, lastOutputTokens: outputTokens }));
      addHistory({ purpose: sb.task, latencyMs, inputTokens, outputTokens, status: "ok" });
      emitTelemetry("request.success", { latencyMs, inputTokens, outputTokens });

    } catch (err) {
      const latencyMs = Math.round(performance.now() - t0);
      const msg = err.message || "Request failed";
      setOutput(`Error: ${msg}\n\nCheck your API key and network connection.`);
      setViewMode("raw");
      setMetrics(m => ({ ...m, totalRequests: m.totalRequests + 1, totalErrors: m.totalErrors + 1, lastLatencyMs: latencyMs }));
      addHistory({ purpose: blocks.task, latencyMs, inputTokens: null, outputTokens: null, status: "err" });
      emitTelemetry("request.error", { latencyMs, error: msg });
    }
    setLoading(false);
  };

  const addHistory = (entry) => {
    setHistory(h => [{ ts: new Date().toLocaleTimeString(), purpose: (entry.purpose || "").slice(0, 45), latencyMs: entry.latencyMs, inputTokens: entry.inputTokens, outputTokens: entry.outputTokens, status: entry.status }, ...h].slice(0, MAX_HISTORY_ENTRIES));
  };

  const copy = () => {
    navigator.clipboard.writeText(output);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const outputLabel = viewMode === "context" ? "Context Inspector" : viewMode === "raw" ? "Raw Output" : "Generated Prompt";

  return (
    <>
      <style>{STYLES}</style>
      <div className="app">

        {/* ── Left panel ── */}
        <div className="panel">
          <div className="logo">Prompt Formatter</div>
          <div className="tagline">6-block architecture · session memory · FinTech AI/ML</div>

          {/* Supabase connection panel */}
          {FEATURES.PROJECTS && (
            <div className="conn-panel">
              <div className="conn-header" onClick={() => setConnOpen(o => !o)}>
                <span className="conn-title">Supabase</span>
                <div className="conn-status">
                  <div className={`conn-dot ${connStatus === "connected" ? "connected" : connStatus === "error" ? "error" : connStatus === "loading" ? "loading" : ""}`} />
                  <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: "9px", color: connStatus === "connected" ? "#5affb4" : connStatus === "error" ? "#ff6b6b" : "#333" }}>
                    {connStatus === "connected" ? "connected" : connStatus === "error" ? "error" : connStatus === "loading" ? "connecting..." : "not connected"}
                  </span>
                </div>
              </div>
              {connOpen && (
                <div className="conn-body" data-testid="conn-body">
                  <div className="conn-field">
                    <label>Project URL</label>
                    <input type="text" value={supabaseUrl} onChange={e => setSupabaseUrl(e.target.value)}
                      placeholder="https://xxxx.supabase.co" data-testid="supabase-url" />
                  </div>
                  <div className="conn-field">
                    <label>Anon Key</label>
                    <input type="password" value={supabaseAnonKey} onChange={e => setSupabaseAnonKey(e.target.value)}
                      placeholder="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..." data-testid="supabase-key" />
                  </div>
                  <button className="conn-test-btn" onClick={testConnection}
                    disabled={!supabaseUrl || !supabaseAnonKey} data-testid="conn-test-btn">
                    Test Connection
                  </button>
                  {connError && <div className="conn-err">{connError}</div>}
                </div>
              )}
            </div>
          )}

          {/* Project bar */}
          {FEATURES.PROJECTS && connStatus === "connected" && (
            <>
              <div className="project-bar" data-testid="project-bar">
                <div className="project-bar-header">
                  <span className="project-bar-label">Projects</span>
                  {activeProjectId && (
                    <span className={`proj-save-indicator ${saveStatus === "saving" ? "saving" : saveStatus === "saved" ? "saved" : ""}`}>
                      {saveStatus === "saving" ? "saving..." : saveStatus === "saved" ? "✓ saved" : ""}
                    </span>
                  )}
                  <div className="project-bar-actions">
                    <button className={`pbar-btn save-btn ${saveStatus}`} onClick={saveToProject}
                      disabled={!activeProjectId} data-testid="save-project-btn">
                      Save
                    </button>
                    <button className="pbar-btn" onClick={handleCreateProject} data-testid="create-project-btn">
                      + New
                    </button>
                  </div>
                </div>

                <div className="project-list">
                  {projectsLoading && <div className="no-projects">Loading...</div>}
                  {!projectsLoading && projects.length === 0 && (
                    <div className="no-projects">No projects yet — create one to get started</div>
                  )}
                  {projects.map(p => (
                    <div
                      key={p.id}
                      className={`project-item ${p.id === activeProjectId ? "active" : ""}`}
                      onClick={() => { if (renamingId !== p.id) switchToProject(p.id); }}
                      data-testid={`project-item-${p.id}`}
                    >
                      {renamingId === p.id ? (
                        <input
                          className="project-item-name-input"
                          value={renameValue}
                          onChange={e => setRenameValue(e.target.value)}
                          onBlur={handleRenameSubmit}
                          onKeyDown={e => { if (e.key === "Enter") handleRenameSubmit(); if (e.key === "Escape") setRenamingId(null); }}
                          autoFocus
                          data-testid="rename-input"
                          onClick={e => e.stopPropagation()}
                        />
                      ) : (
                        <span className="project-item-name"
                          onDoubleClick={e => { e.stopPropagation(); setRenamingId(p.id); setRenameValue(p.name); }}
                          title="Double-click to rename">
                          {p.name}
                        </span>
                      )}
                      {p.cloned_from && <span className="project-item-cloned">clone</span>}
                      <span className="project-item-meta">{relativeTime(p.updated_at)}</span>
                      <div className="project-item-actions">
                        <button className="proj-action clone" title="Clone project"
                          onClick={e => { e.stopPropagation(); handleCloneProject(p.id); }}
                          data-testid={`clone-project-${p.id}`}>⧉</button>
                        <button className="proj-action del" title="Delete project"
                          onClick={e => { e.stopPropagation(); if (confirm(`Delete "${p.name}"?`)) removeProject(p.id); }}
                          data-testid={`delete-project-${p.id}`}>✕</button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <hr className="divider" />
            </>
          )}

          {/* Security */}
          {FEATURES.SECURITY && (
            <>
              <div className="security-banner">
                <div className="s-icon">⬡</div>
                <p><strong>Security pattern:</strong> key as bearer header. Production: backend proxy — never ship client-side keys.</p>
              </div>
              <div className="key-field">
                <label>API Key *</label>
                <input type="password" value={apiKey} onChange={e => setApiKey(e.target.value)}
                  placeholder="sk-ant-..." data-testid="api-key-input" />
                {apiKey && (
                  <div className={`key-status ${keyValidation.valid ? "valid" : "invalid"}`}>
                    {keyValidation.valid ? "✓ key format valid" : `✗ ${keyValidation.reason}`}
                  </div>
                )}
              </div>
              <hr className="divider" />
            </>
          )}

          {/* Session memory drop zone */}
          {FEATURES.SESSION_MEMORY && (
            <>
              <input ref={fileInputRef} type="file" accept=".md" style={{ display: "none" }}
                onChange={handleFileInput} data-testid="file-input" />
              <div
                className={`memory-zone ${dragOver ? "drag-over" : ""} ${loadedFile ? "loaded" : ""}`}
                onClick={() => !loadedFile && fileInputRef.current?.click()}
                onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                onDrop={handleDrop}
                data-testid="memory-zone"
              >
                <div className="mz-header">
                  <span className="mz-icon">{loadedFile ? "◈" : "◇"}</span>
                  <span className="mz-title">Yesterday's Session</span>
                  {loadedFile && <span className="mz-badge">loaded</span>}
                  {loadedFile && <button className="mz-clear" onClick={(e) => { e.stopPropagation(); clearSession(); }}>clear</button>}
                </div>
                {loadedFile
                  ? <div className="mz-file">↳ {loadedFile} · context, arch & constraints restored</div>
                  : <div className="mz-desc">Drop or click to load a <code>.md</code> session file — auto-fills context, architecture, and constraints.</div>
                }
              </div>
              <hr className="divider" />
            </>
          )}

          {/* Task Type Selector */}
          <div className="task-type-section">
            <span className="task-type-label">Task Type</span>
            <div className="task-type-grid">
              {TASK_TYPES.map(tt => (
                <button
                  key={tt.id}
                  className={`task-type-btn ${taskType === tt.id ? "active" : ""}`}
                  style={{ "--type-color": tt.color }}
                  onClick={() => setTaskType(tt.id)}
                  data-testid={`task-type-${tt.id}`}
                >
                  <div className="tt-name">{tt.label}</div>
                  <div className="tt-desc">{tt.description}</div>
                </button>
              ))}
            </div>
          </div>
          <hr className="divider" />

          {/* Blocks 01–05 */}
          {BLOCKS.map(block => (
            <div className="block" key={block.id}>
              <div className="block-header">
                <div className="block-num">{block.number}</div>
                <div className="block-meta">
                  <div className="block-label">{block.label}{block.required && <span className="req">*</span>}</div>
                  <div className="block-desc">{block.description}</div>
                </div>
              </div>
              <textarea rows={block.rows} value={blocks[block.id]}
                onChange={e => updateBlock(block.id, e.target.value)}
                placeholder={block.placeholder} data-testid={`block-${block.id}`} />
            </div>
          ))}

          {/* Block 06 — Architecture & Patterns */}
          <div className="block arch-block">
            <div className="block-header">
              <div className="block-num">06</div>
              <div className="block-meta">
                <div className="block-label" style={{ color: "#a0a0e8" }}>Architecture & Patterns</div>
                <div className="block-desc">Persistent decisions that survive across sessions. Loaded from .md file or filled manually.</div>
              </div>
            </div>
            <div className="arch-sub-grid">
              {ARCH_FIELDS.map(f => (
                <div className="arch-sub" key={f.id}>
                  <div className="arch-sub-label">{f.label}</div>
                  <input type="text" value={arch[f.id]} onChange={e => updateArch(f.id, e.target.value)}
                    placeholder={f.placeholder} data-testid={`arch-${f.id}`} />
                </div>
              ))}
            </div>
          </div>

          {/* Block 07 — Current State Inventory (Refactor/Extract only) */}
          {TASK_TYPES.find(t => t.id === taskType)?.extraBlocks?.includes("inventory") && (
            <div className="block refactor-block refactor-appears" data-testid="block-inventory">
              <div className="block-header">
                <div className="block-num">07</div>
                <div className="block-meta">
                  <div className="block-label" style={{ color: "#ffaa5a" }}>Current State Inventory<span className="req">*</span></div>
                  <div className="block-desc">The map the model needs before touching anything. Without this, a refactor is a guess.</div>
                </div>
              </div>
              <div className="refactor-sub-grid">
                {REFACTOR_INVENTORY_FIELDS.map(f => (
                  <div className="refactor-sub" key={f.id}>
                    <div className="refactor-sub-label">{f.label}</div>
                    <textarea rows={f.rows} value={inventory[f.id]}
                      onChange={e => updateInventory(f.id, e.target.value)}
                      placeholder={f.placeholder} data-testid={`inventory-${f.id}`} />
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Block 08 — Definition of Done (Refactor/Extract only) */}
          {TASK_TYPES.find(t => t.id === taskType)?.extraBlocks?.includes("inventory") && (
            <div className="block refactor-block refactor-appears" data-testid="block-dod">
              <div className="block-header">
                <div className="block-num">08</div>
                <div className="block-meta">
                  <div className="block-label" style={{ color: "#ffaa5a" }}>Definition of Done<span className="req">*</span></div>
                  <div className="block-desc">Replaces "I'll know it when I see it" with a verifiable contract. Required before code is written.</div>
                </div>
              </div>
              <div className="refactor-sub-grid">
                {REFACTOR_DOD_FIELDS.map(f => (
                  <div className="refactor-sub" key={f.id}>
                    <div className="refactor-sub-label">{f.label}</div>
                    <textarea rows={f.rows} value={dod[f.id]}
                      onChange={e => updateDod(f.id, e.target.value)}
                      placeholder={f.placeholder} data-testid={`dod-${f.id}`} />
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* End-of-day export */}
          {FEATURES.SESSION_MEMORY && (
            <div className="eod-section">
              <div className="eod-header" onClick={() => setEodOpen(o => !o)} data-testid="eod-toggle">
                <span className="eod-icon">◑</span>
                <span className="eod-title">End of Day — Export Session</span>
                <span className={`eod-chevron ${eodOpen ? "open" : ""}`}>▾</span>
              </div>
              {eodOpen && (
                <div className="eod-body" data-testid="eod-body">
                  {[
                    { id: "built",    label: "What was built",   placeholder: "- Streaming SSE endpoint /chat\n- React hook useStream() consuming SSE\n- Error boundary for stream failures" },
                    { id: "learned",  label: "What was learned", placeholder: "- FastAPI StreamingResponse needs explicit media_type='text/event-stream'\n- React EventSource doesn't support POST — used fetch + ReadableStream" },
                    { id: "blockers", label: "Blockers",         placeholder: "- pgvector cosine similarity returning wrong order on empty embeddings\n- Need to investigate SQLAlchemy async session scoping" },
                  ].map(f => (
                    <div className="eod-field" key={f.id}>
                      <label>{f.label}</label>
                      <textarea rows={3} value={sessionNotes[f.id]}
                        onChange={e => updateNote(f.id, e.target.value)}
                        placeholder={f.placeholder} data-testid={`eod-${f.id}`} />
                    </div>
                  ))}
                  <button className="eod-export-btn" onClick={handleExport}
                    disabled={!sessionNotes.built.trim()} data-testid="eod-export-btn">
                    ↓ Export connect-the-dots-{new Date().toISOString().slice(0, 10)}.md
                  </button>
                </div>
              )}
            </div>
          )}

          <button className="generate-btn" onClick={generate} disabled={!canSubmit} data-testid="generate-btn">
            {loading ? "Generating..." : "Generate Prompt →"}
          </button>
        </div>

        {/* ── Right panel ── */}
        <div className="right">
          <div className="output-panel">
            <div className="output-header">
              <span className="output-label">{outputLabel}</span>
              <div className="output-actions">
                {FEATURES.OBSERVABILITY && lastContext && (
                  <button className={`ghost-btn ${viewMode === "context" ? "on" : ""}`}
                    onClick={() => setViewMode(v => v === "context" ? "rendered" : "context")}>
                    {viewMode === "context" ? "Hide" : "Inspect Context"}
                  </button>
                )}
                {output && viewMode !== "context" && (
                  <>
                    <button className={`ghost-btn ${viewMode === "rendered" ? "on" : ""}`} onClick={() => setViewMode("rendered")}>Blocks</button>
                    <button className={`ghost-btn ${viewMode === "raw" ? "on" : ""}`} onClick={() => setViewMode("raw")}>Raw</button>
                    <button className={`ghost-btn ${copied ? "on" : ""}`} onClick={copy}>{copied ? "Copied" : "Copy"}</button>
                  </>
                )}
              </div>
            </div>

            {viewMode === "context" && lastContext ? (
              <div className="context-inspector" data-testid="context-panel">
                <div className="ctx-block">
                  <div className="ctx-block-label">Task Type: {TASK_TYPES.find(t => t.id === lastContext.taskType)?.label || "—"}</div>
                  <pre>System prompt variant: {lastContext.taskType}</pre>
                </div>
                <div className="ctx-block">
                  <div className="ctx-block-label">System Prompt</div>
                  <pre>{lastContext.system}</pre>
                </div>
                {BLOCKS.map(b => (
                  <div className="ctx-block" key={b.id}>
                    <div className="ctx-block-label">Block {b.number} — {b.label}</div>
                    <pre>{lastContext.userBlocks[b.id] || "(empty)"}</pre>
                  </div>
                ))}
                <div className="ctx-block">
                  <div className="ctx-block-label">Block 06 — Architecture & Patterns</div>
                  <pre>{Object.entries(lastContext.userArch).filter(([,v]) => v).map(([k, v]) => `${k}: ${v}`).join("\n") || "(empty)"}</pre>
                </div>
                {lastContext.taskType === "refactor" || lastContext.taskType === "extract" ? (
                  <>
                    <div className="ctx-block">
                      <div className="ctx-block-label" style={{ color: "#ffaa5a" }}>Block 07 — Current State Inventory</div>
                      <pre>{Object.entries(lastContext.userInventory || {}).filter(([,v]) => v).map(([k, v]) => `${k}: ${v}`).join("\n") || "(empty)"}</pre>
                    </div>
                    <div className="ctx-block">
                      <div className="ctx-block-label" style={{ color: "#ffaa5a" }}>Block 08 — Definition of Done</div>
                      <pre>{Object.entries(lastContext.userDod || {}).filter(([,v]) => v).map(([k, v]) => `${k}: ${v}`).join("\n") || "(empty)"}</pre>
                    </div>
                  </>
                ) : null}
                <div className="ctx-block">
                  <div className="ctx-block-label">Request Config</div>
                  <pre>{`model:      ${lastContext.model}\nmax_tokens: ${lastContext.max_tokens}`}</pre>
                </div>
              </div>
            ) : (
              <div className="output-box" data-testid="output-box">
                {loading ? (
                  <div className="loading-dots"><span>●</span> <span>●</span> <span>●</span></div>
                ) : viewMode === "rendered" && parsedBlocks.length > 0 ? (
                  <div className="rendered-output">
                    {parsedBlocks.filter(b => b.body).map((b, i) => {
                      const colorClass =
                        b.label === "ARCHITECTURE"           ? "arch" :
                        b.label === "CHANGE BOUNDARY"        ? "refactor-boundary" :
                        b.label === "CURRENT STATE INVENTORY"? "refactor-inv" :
                        b.label === "DEFINITION OF DONE"     ? "refactor-dod" : "";
                      return (
                        <div key={i}>
                          <div className={`out-block-header ${colorClass}`}>{b.label}</div>
                          <div className="out-block-body">{b.body}</div>
                        </div>
                      );
                    })}
                  </div>
                ) : output ? output : (
                  <span className="placeholder">{`Select a task type, fill in the blocks, generate.\n\n  GREENFIELD    01–06  Standard block set\n  REFACTOR      01–08  + Inventory + Definition of Done\n  EXTRACT       01–08  + Inventory + Definition of Done\n  DEBUG         01–06  Standard block set\n\n  Refactor output adds:\n  — CHANGE BOUNDARY  (in scope / out of scope / blast radius)\n  — CURRENT STATE INVENTORY\n  — DEFINITION OF DONE  (behavioral contract + acceptance criteria + rollback)\n\n  ◇   Drop yesterday's .md to restore context\n  ◑   End-of-day export → load tomorrow morning`}</span>
                )}
              </div>
            )}
          </div>

          {FEATURES.OBSERVABILITY && (
            <div className="obs-bar">
              <div className="obs-tabs">
                {["metrics", "history"].map(t => (
                  <button key={t} className={`obs-tab ${obsTab === t ? "active" : ""}`}
                    onClick={() => setObsTab(t)} data-testid={`obs-tab-${t}`}>{t}</button>
                ))}
              </div>
              <div className="obs-content">
                {obsTab === "metrics" && (
                  <div className="metrics-grid" data-testid="metrics-panel">
                    <div><div className="m-label">Requests</div><div className="m-value">{metrics.totalRequests}</div><div className="m-sub">{metrics.totalErrors} error{metrics.totalErrors !== 1 ? "s" : ""}</div></div>
                    <div><div className="m-label">Latency</div><div className={`m-value ${metrics.lastLatencyMs != null ? (metrics.lastLatencyMs < 4000 ? "green" : "red") : ""}`}>{metrics.lastLatencyMs ?? "—"}</div><div className="m-sub">ms</div></div>
                    <div><div className="m-label">Input Tokens</div><div className="m-value">{metrics.lastInputTokens ?? "—"}</div><div className="m-sub">last request</div></div>
                    <div><div className="m-label">Output Tokens</div><div className="m-value">{metrics.lastOutputTokens ?? "—"}</div><div className="m-sub">last request</div></div>
                  </div>
                )}
                {obsTab === "history" && (
                  <div className="history-list" data-testid="history-panel">
                    {history.length === 0 ? <div className="empty-obs">No requests yet</div>
                      : history.map((h, i) => (
                        <div className="history-item" key={i}>
                          <span className="h-time">{h.ts}</span>
                          <span className="h-purpose">{h.purpose || "—"}</span>
                          <span className="h-latency">{h.latencyMs}ms</span>
                          <span className="h-tokens">{h.inputTokens != null ? `${h.inputTokens}t` : "—"}</span>
                          <span className={`h-status ${h.status}`}>{h.status === "ok" ? "✓" : "✗ err"}</span>
                        </div>
                      ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
