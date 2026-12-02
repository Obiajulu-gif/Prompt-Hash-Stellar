/**
 * `ai` and `@ai-sdk/openai` ship as ESM-only packages. The server is compiled
 * to CommonJS, so a static import would become `require()` and fail at runtime.
 * Keep the dynamic imports in one place and let TypeScript preserve them as
 * real `import()` calls in the emitted JavaScript.
 */
import type { streamText } from "ai" with { "resolution-mode": "import" };
import type { openai } from "@ai-sdk/openai" with { "resolution-mode": "import" };

type AiStreaming = {
  streamText: typeof streamText;
  openai: typeof openai;
};

let streamingPromise: Promise<AiStreaming> | undefined;

export function loadAiStreaming(): Promise<AiStreaming> {
  streamingPromise ??= Promise.all([import("ai"), import("@ai-sdk/openai")]).then(
    ([ai, openAi]) => ({ streamText: ai.streamText, openai: openAi.openai }),
  );
  return streamingPromise;
}
