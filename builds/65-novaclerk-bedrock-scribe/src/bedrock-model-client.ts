// Amazon Bedrock adapter for the NovaClerk scribe.
// Runs inside the AWS account that has the BAA. Credentials come from the ECS task role
// (default AWS credential chain) — no keys in code or environment files.
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import type { ScribeModelClient } from "./scribe";

export interface BedrockScribeOptions { modelId: string; region: string; client?: Pick<BedrockRuntimeClient, "send">; }

export class BedrockScribeModelClient implements ScribeModelClient {
  private readonly client: Pick<BedrockRuntimeClient, "send">;
  constructor(private readonly options: BedrockScribeOptions) {
    if (!options.modelId?.trim()) throw new Error("STARTUP_BLOCKED_MISSING_NOVA_BEDROCK_MODEL_ID");
    if (!options.region?.trim()) throw new Error("STARTUP_BLOCKED_MISSING_AWS_REGION");
    this.client = options.client ?? new BedrockRuntimeClient({ region: options.region });
  }
  async complete(input: { system: string; user: string; maxTokens: number }): Promise<string> {
    const response = await this.client.send(new ConverseCommand({
      modelId: this.options.modelId,
      system: [{ text: input.system }],
      messages: [{ role: "user", content: [{ text: input.user }] }],
      inferenceConfig: { maxTokens: input.maxTokens, temperature: 0 },
    }), { abortSignal: AbortSignal.timeout(60000) });
    const text = (response.output?.message?.content ?? [])
      .map(block => ("text" in block && typeof block.text === "string" ? block.text : ""))
      .join("");
    if (!text.trim()) throw new Error("SCRIBE_MODEL_EMPTY_RESPONSE");
    return text;
  }
}
