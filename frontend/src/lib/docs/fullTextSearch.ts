const WORD_TOKEN_STRIP_REGEX = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

const normalize = (value: string) => value.toLowerCase().trim();

const uniqueSorted = (values: string[]) => {
    const filtered = values.map(normalize).filter(Boolean);
    return Array.from(new Set(filtered)).sort();
};

const escapeHtml = (value: string) =>
    value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

export type ParsedDocsQuery = {
    normalized: string;
    operators: string[];
    keywords: string[];
    isHasPredicate: boolean;
};

export type SnippetParts = {
    before: string[];
    match: string;
    after: string[];
};

export const parseDocsQuery = (raw: string): ParsedDocsQuery => {
    const normalized = normalize(raw);

    if (!normalized) {
        return { normalized: '', operators: [], keywords: [], isHasPredicate: false };
    }

    const operators: string[] = [];
    const keywords: string[] = [];

    // While a quote is still open, keep matching the words typed so far.
    for (const [word, phrase] of normalized.matchAll(/"([^"]*)"|[^"\s]+/gu)) {
        if (phrase !== undefined) {
            keywords.push(phrase.replace(/\s+/g, ' '));
        } else if (word.startsWith('has:')) {
            const operator = normalize(word.slice(4));

            if (operator) {
                operators.push(operator);
            }
        } else {
            keywords.push(word);
        }
    }

    const sortedKeywords = uniqueSorted(keywords);

    return {
        normalized,
        operators: uniqueSorted(operators),
        keywords: sortedKeywords,
        isHasPredicate: operators.length > 0,
    };
};

export const extractSnippet = (bodyText: string, keyword: string): SnippetParts | null => {
    if (!bodyText || !keyword) {
        return null;
    }

    const loweredKeyword = normalize(keyword).replace(/\s+/g, ' ');
    if (!loweredKeyword) {
        return null;
    }
    const stripToken = (token: string) => token.replace(WORD_TOKEN_STRIP_REGEX, '');
    const tokens = bodyText.trim().split(/\s+/);
    const length = loweredKeyword.split(' ').length;
    let start: number;
    if (length === 1) {
        start = tokens.findIndex((token) =>
            stripToken(token).toLowerCase().includes(loweredKeyword)
        );
        if (start === -1) return null;
    } else {
        // Match before dropping separators so "wind solar" cannot span "wind & solar".
        const text = tokens.join(' ').toLowerCase();
        const offset = text.indexOf(loweredKeyword);
        if (offset === -1) return null;
        start = text.slice(0, offset).split(' ').length - 1;
    }

    const end = start + length;
    return {
        before: tokens.slice(0, start).filter(stripToken).slice(-2),
        match: tokens.slice(start, end).join(' '),
        after: tokens.slice(end).filter(stripToken).slice(0, 2),
    };
};

const buildSnippetHtml = (snippet: SnippetParts) => {
    const parts: string[] = [];

    if (snippet.before.length) {
        parts.push(escapeHtml(snippet.before.join(' ')));
    }

    parts.push(`<strong>${escapeHtml(snippet.match)}</strong>`);

    if (snippet.after.length) {
        parts.push(escapeHtml(snippet.after.join(' ')));
    }

    return parts.join(' ');
};

const buildSnippetText = (snippet: SnippetParts) =>
    [...snippet.before, snippet.match, ...snippet.after].join(' ');

export const findDocSnippet = (
    doc: { title: string; bodyText?: string },
    keywords: string[]
): { keyword: string; snippetHtml: string; snippetText: string } | null => {
    if (!doc.bodyText || !keywords.length) {
        return null;
    }

    const sortedKeywords = uniqueSorted(keywords);

    for (const keyword of sortedKeywords) {
        const snippet = extractSnippet(doc.bodyText, keyword);

        if (snippet) {
            return {
                keyword,
                snippetHtml: buildSnippetHtml(snippet),
                snippetText: buildSnippetText(snippet),
            };
        }
    }

    return null;
};

export const stripMarkdownToText = (markdown: string) => {
    if (!markdown) {
        return '';
    }

    let text = markdown;

    text = text.replace(/^---[\s\S]*?---/g, ' ');
    text = text.replace(/```[\s\S]*?```/g, ' ');
    text = text.replace(/`[^`]*`/g, ' ');
    text = text.replace(/!\[([^\]]*)]\([^)]*\)/g, '$1');
    text = text.replace(/\[([^\]]+)]\([^)]*\)/g, '$1');
    text = text.replace(/<[^>]+>/g, ' ');
    text = text.replace(/^\s*#+\s*/gm, '');
    text = text.replace(/^\s*>\s*/gm, '');
    text = text.replace(/[*_~]+/g, '');
    text = text.replace(/\bquest trailheads?\b/gi, ' ');
    text = text.replace(/\s+/g, ' ').trim();

    return text;
};
