const CHUNK_SIZE = 1400;

const STOP_WORDS = new Set(
    'a about after all am an and any are as at be been before but by can could describe did do does example for from had has have how i if in into is it its me most my of on or our please should so some tell than that the their them then there these they this those time to up us use was we were what when where which who will with would you your'.split(' ')
);

const RELATED_TERMS = [
    'leadership lead led manage managed mentor mentored coach coached supervise supervised',
    'teamwork collaboration collaborate partner crossfunctional team',
    'conflict disagreement dispute mediate resolve resolution',
    'deadline prioritize prioritization urgent urgency schedule workload',
    'failure fail failed mistake error setback unsuccessful',
    'initiative proactive ownership volunteer spearhead',
    'communication communicate explain present presentation briefing',
    'customer client user stakeholder service',
    'data analysis analytics analyze metrics quantitative statistics',
    'improvement improve optimize optimization efficiency streamline automation',
    'adaptability adapt flexible change transition ambiguity',
    'achievement accomplishment success impact outcome result',
    'challenge obstacle difficult difficulty adversity problem troubleshoot',
    'write wrote written draft',
    'teach taught train',
];

function normalizeWord(word) {
    if (word.length > 4 && word.endsWith('ies')) word = word.slice(0, -3) + 'y';
    else if (word.length > 3 && /[^sui]s$/.test(word)) word = word.slice(0, -1);
    // Reduce forms such as negotiate, negotiated and negotiation to one stem.
    for (;;) {
        const match = word.match(/^(.{4,}?)(ations?|ated?|ating|ions?|ing|ed|ment|er|e)$/);
        if (!match) return word;
        word = match[1].length > 4 ? match[1].replace(/([^aeiouylsz])\1$/, '$1') : match[1];
    }
}

const relatedGroups = RELATED_TERMS.map(group => group.split(' ').map(normalizeWord));
const officeTerms = ['excel', 'word', 'outlook', 'powerpoint'].map(normalizeWord);

function tokenize(text) {
    return (text.toLowerCase().normalize('NFKC').replace(/cross[-\s]functional/g, 'crossfunctional')
        .match(/[\p{L}\p{N}]+/gu) ?? [])
        .filter(word => word.length > 1 && !STOP_WORDS.has(word))
        .map(normalizeWord);
}

function queryWeights(query) {
    const direct = new Set(tokenize(query));
    const weights = new Map([...direct].map(word => [word, 1]));
    for (const group of relatedGroups) {
        if (!group.some(word => direct.has(word))) continue;
        for (const word of group) {
            if (!weights.has(word)) weights.set(word, 0.35);
        }
    }
    if (/\b(?:office(?:\s+suite)?|microsoft\s+365|m365)\b/i.test(query)) {
        for (const word of officeTerms) {
            if (!weights.has(word)) weights.set(word, 0.5);
        }
    }
    return weights;
}

function chunkText(text) {
    const chunks = [];
    for (let section of text.split(/\r?\n[\t ]*\r?\n+/)) {
        section = section.trim();
        while (section.length > CHUNK_SIZE) {
            const head = section.slice(0, CHUNK_SIZE);
            const sentenceEnd = [...head.matchAll(/[.!?](?=\s)|\n/g)].at(-1)?.index ?? 0;
            const wordEnd = head.search(/\s+\S*$/);
            const end = sentenceEnd >= CHUNK_SIZE / 2
                ? sentenceEnd + 1
                : wordEnd >= CHUNK_SIZE / 2 ? wordEnd : CHUNK_SIZE;
            chunks.push(section.slice(0, end).trim());
            section = section.slice(end).trim();
        }
        if (section) chunks.push(section);
    }
    return chunks;
}

function fingerprint(text) {
    const words = text.toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? [];
    const shingles = new Set();
    for (let i = 0; i + 2 < words.length; i++) {
        shingles.add(words.slice(i, i + 3).join(' '));
    }
    return { normalized: words.join(' ') || text, shingles };
}

const isShort = words => words.length < 8;
export const isShortText = text => isShort(text.normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? []);

// Capitalized words inside a sentence, such as an employer's name.
function findNames(text) {
    return (text.normalize('NFKC').match(/(?<=[\p{L}\p{N},;:'\u2019&/(-]\s*)(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{N}]+/gu) ?? [])
        .map(name => name.toLowerCase());
}

// Returns a check that rejects text an earlier item already covers. A near-copy is
// dropped only if it has no word of its own, or is another version of the same item
// (same group, different ID) that names nobody new. The same story told about another
// employer is a different fact, not a correction.
// Short text such as "Six years." only counts as a copy when its context matches too.
export function createDuplicateFilter() {
    const exact = new Set();
    const byShingle = new Map();
    return ({ id, text, hint = '', group = '' }) => {
        const { normalized, shingles } = fingerprint(text);
        const wordList = normalized.split(' ');
        const key = isShort(wordList) ? `${hint.trim().toLowerCase()}\n${normalized}` : normalized;
        if (exact.has(key)) return false;
        const words = new Set(wordList);
        let names = null;
        const shared = new Map();
        for (const shingle of shingles) {
            for (const earlier of byShingle.get(shingle) ?? []) shared.set(earlier, (shared.get(earlier) ?? 0) + 1);
        }
        for (const [earlier, count] of shared) {
            const smaller = Math.min(earlier.size, shingles.size);
            const larger = Math.max(earlier.size, shingles.size);
            if (smaller < 6 || smaller < larger * 0.72 || count / larger < 0.78) continue;
            const isVersion = group && group === earlier.group && id !== earlier.id &&
                (names ??= findNames(text)).every(name => earlier.words.has(name));
            if (isVersion || [...words].every(word => earlier.words.has(word))) return false;
        }
        exact.add(key);
        const entry = { id, group, words, size: shingles.size };
        for (const shingle of shingles) {
            if (!byShingle.has(shingle)) byShingle.set(shingle, []);
            byShingle.get(shingle).push(entry);
        }
        return true;
    };
}

function shorten(text, limit) {
    if (text.length <= limit) return text;
    const mark = ' (\u2026)';
    const room = limit - mark.length;
    if (room < 20) return '';
    const head = text.slice(0, room);
    const end = head.search(/\s+\S*$/);
    return (end >= room * 0.8 ? head.slice(0, end) : head).trimEnd() + mark;
}

// List preferred records first. `group` links versions of one item, and the earliest listed is kept.
export function createLocalIndex(records) {
    const sources = [];
    const chunks = [];
    const postings = new Map();
    const isNewSource = createDuplicateFilter();
    const isNewChunk = createDuplicateFilter();
    let totalWords = 0;

    for (const { id, text, hint = '', group = '', turn = 0 } of records) {
        const cleaned = text.trim();
        if (!cleaned || !isNewSource({ id, text: cleaned, hint, group })) continue;
        sources.push({ id, text: cleaned });
        const hintWords = new Set(tokenize(hint));
        for (const [position, excerpt] of chunkText(cleaned).entries()) {
            if (!isNewChunk({ id, text: excerpt, hint, group })) continue;
            const words = tokenize(excerpt);
            const frequencies = new Map();
            for (const word of words) frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
            for (const word of hintWords) {
                frequencies.set(word, (frequencies.get(word) ?? 0) + 0.5);
            }
            const chunk = { id, text: excerpt, position, turn, order: chunks.length, length: words.length };
            totalWords += chunk.length;
            chunks.push(chunk);
            for (const [word, count] of frequencies) {
                if (!postings.has(word)) postings.set(word, []);
                postings.get(word).push({ chunk, count });
            }
        }
    }

    // Opening passages of every record first, so leftover space is shared between records.
    // `turn` lets two kinds of record alternate instead of one kind using all the space.
    const spread = [...chunks].sort((left, right) => left.position - right.position || left.turn - right.turn);
    const averageLength = totalWords / chunks.length || 1;

    function rank(query) {
        const scores = new Map();
        for (const [word, weight] of queryWeights(query)) {
            const matches = postings.get(word);
            if (!matches) continue;
            const rarity = Math.log1p((chunks.length - matches.length + 0.5) / (matches.length + 0.5));
            for (const { chunk, count } of matches) {
                const lengthPenalty = 1.2 * (0.25 + 0.75 * chunk.length / averageLength);
                const score = weight * rarity * (count * 2.2) / (count + lengthPenalty);
                scores.set(chunk, (scores.get(chunk) ?? 0) + score);
            }
        }
        return [...scores.keys()].sort((left, right) => scores.get(right) - scores.get(left));
    }

    function search(queries, { maxChars = 10000 } = {}) {
        const budget = Math.floor(maxChars);
        if (!Number.isFinite(budget) || budget <= 0 || !sources.length) return [];
        if (sources.reduce((length, source) => length + source.text.length, 0) <= budget) {
            return sources.map(({ id, text }) => ({ id, text }));
        }
        const selected = [];
        const considered = new Set();
        let remaining = budget;

        function add(chunk, limit = remaining) {
            if (considered.has(chunk)) return false;
            considered.add(chunk);
            const text = shorten(chunk.text, Math.min(limit, remaining));
            if (!text) return false;
            selected.push({ ...chunk, text });
            remaining -= text.length;
            return true;
        }

        const ranked = queries.filter(query => query.trim()).map(rank).filter(list => list.length);
        // Reserve room for one ranked excerpt per question before spending on extra matches.
        ranked.forEach((list, index) => {
            const limit = Math.floor(remaining / (ranked.length - index));
            if (limit > 0) list.some(chunk => add(chunk, limit));
        });
        let added = true;
        while (remaining > 0 && added) {
            added = false;
            for (const list of ranked) {
                if (remaining > 0 && list.some(chunk => add(chunk))) added = true;
            }
        }
        // Wording often differs from the question, so use leftover space for passages that did not match.
        // Only cut a passage short when nothing matched at all.
        const matched = selected.length > 0;
        for (const chunk of spread) {
            if (remaining <= 0) break;
            if (!matched || chunk.text.length <= remaining) add(chunk);
        }
        selected.sort((left, right) => left.order - right.order);
        // Flag a passage that skips over text from the same record.
        return selected.map(({ id, text, position }, index) => {
            const before = selected[index - 1];
            const gap = before?.id === id && before.position !== position - 1;
            return { id, text, ...(gap && { gap }) };
        });
    }

    return { search };
}
