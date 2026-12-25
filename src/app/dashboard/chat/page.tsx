"use client";

import { useState, useRef, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Send, Bot, User, RefreshCcw, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { motion, AnimatePresence } from "framer-motion";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { useQueryClient } from "@tanstack/react-query";

const PLAYGROUND_SESSION_KEY = "docxbot_playground_session_id";

function generateSessionId(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return `playground_${crypto.randomUUID()}`;
    }
    return `playground_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export default function ChatPage() {
    const queryClient = useQueryClient();
    const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
    const [sessionId, setSessionId] = useState<string>("");
    const [messages, setMessages] = useState<Array<{ id: string; role: string; content: string }>>([]);
    const [input, setInput] = useState("");
    const [isLoading, setIsLoading] = useState(false);
    const messagesEndRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const storedSessionId =
            typeof window !== "undefined" ? window.sessionStorage.getItem(PLAYGROUND_SESSION_KEY) : null;
        const resolvedSessionId = storedSessionId || generateSessionId();
        if (!storedSessionId && typeof window !== "undefined") {
            window.sessionStorage.setItem(PLAYGROUND_SESSION_KEY, resolvedSessionId);
        }
        setSessionId(resolvedSessionId);
        fetchActiveWorkspace();
    }, []);

    const fetchActiveWorkspace = async () => {
        try {
            const res = await fetch("/api/workspaces/active");
            if (res.ok) {
                const data = await res.json();
                if (data.id) setActiveWorkspaceId(data.id);
            }
        } catch (error) {
            toast.error("Failed to load workspace");
        }
    };

    const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        setInput(e.target.value);
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        const trimmedInput = input.trim();
        if (!trimmedInput || !activeWorkspaceId || isLoading) return;

        const activeSessionId = sessionId || generateSessionId();
        if (!sessionId) {
            setSessionId(activeSessionId);
        }

        const userMessage = { id: Date.now().toString(), role: "user", content: trimmedInput };
        const historySnapshot = messages.map(({ role, content }) => ({ role, content }));
        const assistantId = (Date.now() + 1).toString();

        setMessages((prev) => [...prev, userMessage]);
        setInput("");
        setIsLoading(true);

        try {
            const res = await fetch("/api/chat/stream", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    workspaceId: activeWorkspaceId,
                    sessionId: activeSessionId,
                    message: trimmedInput,
                    conversationHistory: historySnapshot,
                }),
            });

            if (!res.ok) {
                const errPayload = await res.json().catch(() => null);
                throw new Error(
                    (errPayload && typeof errPayload.error === "string" && errPayload.error) ||
                        `Chat request failed (${res.status})`
                );
            }

            if (!res.body) {
                throw new Error("Empty response stream from server");
            }

            const reader = res.body.getReader();
            const decoder = new TextDecoder();

            setMessages((prev) => [...prev, { id: assistantId, role: "assistant", content: "" }]);

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = decoder.decode(value, { stream: true });
                if (chunk) {
                    setMessages((prev) =>
                        prev.map((msg) =>
                            msg.id === assistantId ? { ...msg, content: msg.content + chunk } : msg
                        )
                    );
                }
            }

            const trailingChunk = decoder.decode();
            if (trailingChunk) {
                setMessages((prev) =>
                    prev.map((msg) =>
                        msg.id === assistantId ? { ...msg, content: msg.content + trailingChunk } : msg
                    )
                );
            }

            queryClient.invalidateQueries({ queryKey: ["dashboardSummary"] });
        } catch (error) {
            setMessages((prev) =>
                prev.filter((msg) => !(msg.id === assistantId && msg.content.length === 0))
            );
            toast.error(error instanceof Error ? error.message : "Failed to generate response");
        } finally {
            setIsLoading(false);
        }
    };

    useEffect(() => {
        messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }, [messages]);

    return (
        <div className="h-[calc(100vh-6rem)] flex flex-col bg-white">
            {/* Header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-zinc-200 bg-white">
                <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-full bg-indigo-50 text-indigo-600 flex items-center justify-center">
                        <Bot size={20} />
                    </div>
                    <div>
                        <h1 className="font-bold text-zinc-900">AI Playground</h1>
                        <p className="text-xs text-zinc-500">Testing environment</p>
                    </div>
                </div>
                <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                        setMessages([]);
                        const nextId = generateSessionId();
                        setSessionId(nextId);
                        if (typeof window !== "undefined") {
                            window.sessionStorage.setItem(PLAYGROUND_SESSION_KEY, nextId);
                        }
                    }}
                    className="text-zinc-500"
                >
                    <RefreshCcw className="w-4 h-4 mr-2" />
                    Reset Chat
                </Button>
            </div>

            {/* Chat Area */}
            <div className="flex-1 overflow-y-auto p-6 space-y-6 bg-zinc-50/50">
                {messages.length === 0 && (
                    <div className="h-full flex flex-col items-center justify-center text-center p-8 opacity-50">
                        <Sparkles className="w-12 h-12 text-indigo-300 mb-4" />
                        <h3 className="text-lg font-medium text-zinc-900">Ready to test</h3>
                        <p className="text-sm text-zinc-500 max-w-sm">
                            Ask questions about your uploaded documents to verify the AI's responses.
                        </p>
                    </div>
                )}

                <AnimatePresence>
                    {messages.map((msg) => (
                        <motion.div
                            key={msg.id}
                            initial={{ opacity: 0, y: 10 }}
                            animate={{ opacity: 1, y: 0 }}
                            className={`flex gap-4 ${msg.role === "user" ? "justify-end" : "justify-start"}`}
                        >
                            {msg.role === "assistant" && (
                                <Avatar className="h-8 w-8 border border-zinc-200 bg-white flex-shrink-0">
                                    <AvatarFallback className="bg-indigo-50 text-indigo-600 text-xs">AI</AvatarFallback>
                                </Avatar>
                            )}

                            <div
                                className={`max-w-[80%] rounded-2xl px-5 py-3 text-sm leading-relaxed shadow-sm
                                    ${msg.role === "user"
                                        ? "bg-zinc-900 text-white rounded-tr-sm"
                                        : "bg-white border border-zinc-200 text-zinc-800 rounded-tl-sm"
                                    }`}
                            >
                                {msg.content}
                            </div>

                            {msg.role === "user" && (
                                <Avatar className="h-8 w-8 border border-zinc-200 bg-white flex-shrink-0">
                                    <AvatarFallback className="bg-zinc-100 text-zinc-600 text-xs">ME</AvatarFallback>
                                </Avatar>
                            )}
                        </motion.div>
                    ))}
                </AnimatePresence>

                {isLoading && (
                    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="flex gap-4">
                        <Avatar className="h-8 w-8 border border-zinc-200 bg-white flex-shrink-0">
                            <AvatarFallback className="bg-indigo-50 text-indigo-600 text-xs">AI</AvatarFallback>
                        </Avatar>
                        <div className="bg-white border border-zinc-200 rounded-2xl rounded-tl-sm px-4 py-3 shadow-sm flex items-center gap-1">
                            <div className="w-1.5 h-1.5 bg-zinc-400 rounded-full animate-bounce [animation-delay:-0.3s]" />
                            <div className="w-1.5 h-1.5 bg-zinc-400 rounded-full animate-bounce [animation-delay:-0.15s]" />
                            <div className="w-1.5 h-1.5 bg-zinc-400 rounded-full animate-bounce" />
                        </div>
                    </motion.div>
                )}
                <div ref={messagesEndRef} />
            </div>

            {/* Input Area */}
            <div className="p-4 bg-white border-t border-zinc-200">
                <form onSubmit={handleSubmit} className="relative max-w-4xl mx-auto flex items-center gap-2">
                    <Input
                        value={input}
                        onChange={handleInputChange}
                        placeholder="Type your message..."
                        className="flex-1 pr-12 h-11 bg-zinc-50 border-zinc-200 focus:bg-white transition-all rounded-full"
                        disabled={isLoading}
                    />
                    <Button
                        type="submit"
                        size="icon"
                        className="absolute right-1 w-9 h-9 rounded-full bg-zinc-900 hover:bg-zinc-800"
                        disabled={isLoading || !input.trim()}
                    >
                        <Send className="w-4 h-4 text-white" />
                    </Button>
                </form>
            </div>
        </div>
    );
}
