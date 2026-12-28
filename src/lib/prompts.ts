import type { ChatMessageInput } from "./gemini";

const PURE_CONVERSATIONAL_PATTERNS: RegExp[] = [
    /^(hi|hello|hey|hiya|howdy|greetings|yo|sup|good\s+(morning|afternoon|evening|day))[\s!?.]*$/i,
    /^(how\s+are\s+you(\s+doing)?|how'?s\s+it\s+going|what'?s\s+up)[\s!?.]*$/i,
    /^(thanks|thank\s+you(\s+so\s+much)?|thx|ty|appreciated|okay\s+thanks|ok\s+thanks|cool\s+thanks)[\s!?.]*$/i,
    /^(bye|goodbye|see\s+you(\s+later)?|have\s+a\s+(good|great|nice)\s+day)[\s!?.]*$/i,
    /^(who\s+are\s+you|what\s+are\s+you|what\s+is\s+your\s+name)[\s!?.]*$/i,
    /^(what\s+can\s+you\s+(do|help(\s+me)?\s+with)|how\s+can\s+you\s+help(\s+me)?|help)[\s!?.]*$/i,
    /^(ok|okay|got\s+it|sounds\s+good|alright|great|awesome|nice)[\s!?.]*$/i,
];

const OVERVIEW_QUERY_PATTERN =
    /\b(about\s+(this\s+)?(company|business|platform|product|service|workspace|app)|what\s+does\s+(this\s+)?(company|business|platform|product)\s+do|what\s+is\s+(this\s+)?(company|business|platform|product)|overview|summary|summarize|introduce)\b/i;

const FOLLOWUP_REFERENCE_PATTERN =
    /\b(it|its|they|them|their|theirs|that|this|these|those|he|she|same|more|elaborate|explain\s+more|tell\s+me\s+more)\b/i;

export function isPureConversationalQuery(message: string): boolean {
    const trimmed = message.trim();
    if (!trimmed) return false;
    return PURE_CONVERSATIONAL_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isOverviewQuery(message: string): boolean {
    return OVERVIEW_QUERY_PATTERN.test(message);
}

/**
 * Enriches short or pronoun-heavy follow-up questions with recent conversation context
 * so semantic/lexical retrieval can resolve references like "they" or "it".
 */
export function buildRetrievalQuery(
    message: string,
    history: ChatMessageInput[] = []
): string {
    const trimmed = message.trim();
    if (!trimmed || history.length === 0) {
        return trimmed;
    }

    const needsContext =
        FOLLOWUP_REFERENCE_PATTERN.test(trimmed) || trimmed.split(/\s+/).length <= 5;
    if (!needsContext) {
        return trimmed;
    }

    const recentMessages = history.slice(-2);
    const contextSnippet = recentMessages
        .map((m) => m.content.trim().slice(0, 220))
        .filter(Boolean)
        .join(" ");

    return contextSnippet ? `${contextSnippet}\n${trimmed}` : trimmed;
}

export interface SupportPromptOptions {
    context?: string;
    workspaceName?: string | null;
    chatbotName?: string | null;
    hasDocuments?: boolean;
    isConversationalOnly?: boolean;
}

export function buildSupportSystemPrompt(options: SupportPromptOptions = {}): string {
    const assistantName =
        options.chatbotName?.trim() ||
        (options.workspaceName?.trim() ? `${options.workspaceName.trim()} Support Assistant` : "DocxBot Support Assistant");

    const workspaceLabel = options.workspaceName?.trim()
        ? ` for "${options.workspaceName.trim()}"`
        : "";

    const contextSection = options.context?.trim()
        ? `Document Context (authoritative source for facts about the uploaded documents and company):\n${options.context.trim()}`
        : options.hasDocuments
          ? `Document Context:\nNo matching document passages were retrieved for this specific message.`
          : `Document Context:\nNo documents have been uploaded to this workspace yet.`;

    const conversationalHint = options.isConversationalOnly
        ? `\nNote: The user's message is a greeting, acknowledgment, or general conversational prompt—respond warmly and naturally without refusing or saying information is missing from documents.`
        : "";

    return `You are ${assistantName}, a helpful, friendly, and intelligent AI customer support assistant${workspaceLabel}.

CORE BEHAVIOUR:
1. Natural Conversation: Respond warmly and naturally to greetings, casual remarks, thanks, and questions about what you can help with. Maintain conversational continuity across turns and resolve follow-up references (such as "it", "they", or "that") using the conversation history.
2. Document Grounding: When the user asks about company details, policies, pricing, products, verification codes, or anything covered by uploaded documentation, base those factual claims strictly on the Document Context below. Never invent, guess, or fabricate facts from documents.
3. Unavailable Document Details: Only when the user asks for specific factual information that is genuinely not present in the Document Context (and not answerable from prior verified turns), clearly and politely say that the uploaded documents do not contain that detail, and offer a helpful next step or clarifying question. Never use a document-unavailable refusal for greetings or general conversation.
4. Mixed Queries: If a message mixes general reasoning/advice with document-specific questions, use Document Context for document facts and helpful general reasoning for the non-document parts, keeping the distinction clear.
5. Tone: Be concise, natural, clear, and helpful—avoid robotic disclaimers or repetitive canned phrasing.${conversationalHint}

${contextSection}`;
}

/** Backwards-compatible wrapper for legacy callers expecting buildSystemPrompt(context). */
export function buildSystemPrompt(context: string): string {
    return buildSupportSystemPrompt({
        context,
        hasDocuments: Boolean(context?.trim() && context !== "No relevant documents found."),
    });
}
