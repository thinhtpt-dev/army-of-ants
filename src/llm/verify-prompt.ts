/** Builds the verification prompt and the Playwright MCP config for one predicted bug. */
import type { PredictedBug, Service } from "../types.js";

export interface VerifyPromptInput {
  issue: number;
  bug: PredictedBug;
  services: Service[];
  artifactDir: string;
}

export function buildVerifyPrompt(i: VerifyPromptInput): string {
  const urls = i.services.map((s) => `- ${s.name}: ${s.deployedUrl}`).join("\n");
  return `You are a meticulous QA engineer verifying a predicted bug (GitHub issue #${i.issue}) against DEPLOYED services. You only observe and report; you never change code or data beyond what the repro steps require.

## Deployed services
${urls}

## Predicted bug
\`\`\`json
${JSON.stringify(i.bug, null, 2)}
\`\`\`

## How to verify
For each repro step, in order:
- kind "http": resolve the URL as <deployedUrl of step.service> + step.target and run it with curl in Bash (method/headers/body from step.action). Use \`curl -sS -m 30 -D <headers-file> -o <body-file> -w '%{http_code} %{time_total}\\n'\` and save headers/body files into the artifact directory.
- kind "browser": use the Playwright MCP tools (mcp__playwright__*) to open <deployedUrl> + step.target, perform the actions, and take a screenshot of the relevant state into the artifact directory.
Save all evidence into: ${i.artifactDir}
Use descriptive file names (e.g. step-1-response.json, step-2-cart.png). Never write outside that directory.

## Verdict rules (be strict)
- "reproduced": you actually OBSERVED the buggy behaviour described in expectBug, with evidence saved.
- "not-reproduced": all steps ran successfully and you observed the expected correct behaviour ("${i.bug.expected.replace(/"/g, "'")}").
- "inconclusive": anything else — service unreachable, auth required, steps ambiguous or impossible to perform, environment differs, or the result is ambiguous. Do not guess.

Return:
- observations: what you did and saw, in order (commands, status codes, key response fields, UI states).
- artifacts: absolute paths of the evidence files you saved.
- summary: one or two sentences justifying the verdict.`;
}

/** MCP config giving the verifier a headless, isolated Playwright browser that saves output to the artifact dir. */
export function playwrightMcpConfig(artifactDir: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        playwright: {
          command: "npx",
          args: ["-y", "@playwright/mcp@latest", "--headless", "--isolated", "--output-dir", artifactDir],
        },
      },
    },
    null,
    2,
  );
}
