import mammoth from "mammoth";

type PdfParseResult = {
    text?: string;
    numpages?: number;
};

type PdfParseFn = (
    dataBuffer: Buffer | Uint8Array,
    options?: Record<string, unknown>
) => Promise<PdfParseResult>;

// Import lib/pdf-parse.js directly to bypass pdf-parse/index.js's !module.parent debug file read.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfParse = require("pdf-parse/lib/pdf-parse.js") as PdfParseFn;

export async function extractTextFromPDF(buffer: Buffer): Promise<string> {
    if (!buffer || buffer.byteLength === 0) {
        throw new Error("Empty PDF buffer");
    }

    // Copy into an isolated Uint8Array (byteOffset === 0) because Node Buffers < 8KB
    // share a pooled ArrayBuffer slab and pdf-parse's bundled pdf.js reads from offset 0.
    const isolatedBytes = new Uint8Array(buffer);
    const data = await pdfParse(isolatedBytes);

    if (typeof data?.text !== "string") {
        throw new Error("PDF extraction returned invalid text output");
    }

    return data.text;
}

export async function extractTextFromDOCX(buffer: Buffer): Promise<string> {
    const result = await mammoth.extractRawText({ buffer });
    return result.value;
}

export async function extractTextFromTXT(buffer: Buffer): Promise<string> {
    return buffer.toString("utf-8");
}

export function chunkText(text: string, chunkSize: number = 1000, overlap: number = 200): string[] {
    const chunks: string[] = [];
    let start = 0;

    while (start < text.length) {
        const end = start + chunkSize;
        const chunk = text.slice(start, end);
        chunks.push(chunk);
        start = end - overlap;

        // Safety break for very small text or infinite loops
        if (start >= text.length || chunk.length < chunkSize - overlap) break;
    }

    return chunks;
}

export async function processDocument(
    buffer: Buffer,
    fileType: string
): Promise<string[]> {
    let text: string;

    switch (fileType) {
        case "application/pdf":
            text = await extractTextFromPDF(buffer);
            break;
        case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
            text = await extractTextFromDOCX(buffer);
            break;
        case "text/plain":
            text = await extractTextFromTXT(buffer);
            break;
        default:
            throw new Error(`Unsupported file type: ${fileType}`);
    }

    return chunkText(text);
}
