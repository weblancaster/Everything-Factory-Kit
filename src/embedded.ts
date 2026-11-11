// @ts-nocheck
import startHereMd from "../START-HERE.md" with { type: "text" };
import draftTemplate from "../templates/draft.example.yaml" with { type: "text" };
import checkTemplate from "../templates/check-nonempty.ts" with { type: "text" };
import planTemplate from "../templates/plan.example.yaml" with { type: "text" };
import readinessLens from "../templates/plan-review/readiness.yaml" with { type: "text" };
import contentFactory from "../examples/content-marketing/factory.yaml" with { type: "text" };
import contentCheck from "../examples/content-marketing/checks/post-rules.ts" with { type: "text" };
import supportFactory from "../examples/customer-support/factory.yaml" with { type: "text" };
import supportCheck from "../examples/customer-support/checks/reply-rules.ts" with { type: "text" };
import analyticsFactory from "../examples/data-analytics/factory.yaml" with { type: "text" };
import analyticsCheck from "../examples/data-analytics/checks/metrics-valid.ts" with { type: "text" };
import researchFactory from "../examples/research-report/factory.yaml" with { type: "text" };
import researchCheck from "../examples/research-report/checks/claims-grounded.ts" with { type: "text" };
import salesFactory from "../examples/sales-outreach/factory.yaml" with { type: "text" };
import salesCheck from "../examples/sales-outreach/checks/email-rules.ts" with { type: "text" };
import softwareFactory from "../examples/software/factory.yaml" with { type: "text" };
import softwareCheck from "../examples/software/checks/tests-pass.ts" with { type: "text" };
import softwarePlanReview from "../examples/software/plan-review/software.yaml" with { type: "text" };

type EmbeddedExample = {
  "factory.yaml": string;
  checks: Record<string, string>;
  files: Record<string, string>;
};

const EXAMPLES: Record<string, EmbeddedExample> = {
  "content-marketing": {
    "factory.yaml": contentFactory,
    checks: { "post-rules.ts": contentCheck },
    files: {},
  },
  "customer-support": {
    "factory.yaml": supportFactory,
    checks: { "reply-rules.ts": supportCheck },
    files: {},
  },
  "data-analytics": {
    "factory.yaml": analyticsFactory,
    checks: { "metrics-valid.ts": analyticsCheck },
    files: {},
  },
  "research-report": {
    "factory.yaml": researchFactory,
    checks: { "claims-grounded.ts": researchCheck },
    files: {},
  },
  "sales-outreach": {
    "factory.yaml": salesFactory,
    checks: { "email-rules.ts": salesCheck },
    files: {},
  },
  software: {
    "factory.yaml": softwareFactory,
    checks: { "tests-pass.ts": softwareCheck },
    files: { "plan-review/software.yaml": softwarePlanReview },
  },
};

export const embeddedGuide = (): string => startHereMd;
export const embeddedDraftTemplate = (): string => draftTemplate;
export const embeddedCheckTemplate = (): string => checkTemplate;
export const embeddedPlanTemplate = (): string => planTemplate;
export const embeddedReadinessLens = (): string => readinessLens;
export const embeddedExampleNames = (): string[] => Object.keys(EXAMPLES).sort();
export const embeddedExample = (name: string): EmbeddedExample | null => EXAMPLES[name] ?? null;
