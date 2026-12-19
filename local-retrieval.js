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
];

function normalizeWord(word) {
    if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
    if (word.length > 3 && /[^sui]s$/.test(word)) return word.slice(0, -1);
    return word;
}

const relatedGroups = RELATED_TERMS.map(group => group.split(' ').map(normalizeWord));
const officeTerms = ['excel', 'word', 'outlook', 'powerpoint'];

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

function similar(left, right) {
    if (left.normalized === right.normalized) return true;
    const smaller = Math.min(left.shingles.size, right.shingles.size);
    const larger = Math.max(left.shingles.size, right.shingles.size);
    if (smaller < 6 || smaller < larger * 0.72) return false;
    let shared = 0;
    for (const shingle of left.shingles) {
        if (right.shingles.has(shingle)) shared++;
    }
    return shared / larger >= 0.78;
}

function shorten(text, limit) {
    if (text.length <= limit) return text;
    const head = text.slice(0, limit);
    const end = head.search(/\s+\S*$/);
    return (end >= limit * 0.8 ? head.slice(0, end) : head).trimEnd();
}

export function createLocalIndex(records) {
    const sources = [];
    const chunks = [];
    const postings = new Map();
    let totalWords = 0;

    for (const { id, text, hint = '' } of records) {
        const cleaned = text.trim();
        if (!cleaned) continue;
        sources.push({ id, text: cleaned, fingerprint: fingerprint(cleaned) });
        const hintWords = new Set(tokenize(hint));
        for (const excerpt of chunkText(cleaned)) {
            const words = tokenize(excerpt);
            const frequencies = new Map();
            for (const word of words) frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
            for (const word of hintWords) {
                frequencies.set(word, (frequencies.get(word) ?? 0) + 0.5);
            }
            const chunk = { id, text: excerpt, fingerprint: fingerprint(excerpt), length: words.length };
            totalWords += chunk.length;
            chunks.push(chunk);
            for (const [word, count] of frequencies) {
                if (!postings.has(word)) postings.set(word, []);
                postings.get(word).push({ chunk, count });
            }
        }
    }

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
        const selected = [];
        const considered = new Set();
        let remaining = budget;

        function add(chunk, limit = remaining) {
            if (considered.has(chunk)) return false;
            considered.add(chunk);
            if (selected.some(item => similar(item.fingerprint, chunk.fingerprint))) return false;
            const text = shorten(chunk.text, Math.min(limit, remaining));
            if (!text) return false;
            selected.push({ ...chunk, text });
            remaining -= text.length;
            return true;
        }

        if (sources.reduce((length, source) => length + source.text.length, 0) <= budget) {
            sources.forEach(source => add(source));
        } else {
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
            // An empty or weak query still gets source material, spread across records.
            if (!selected.length) {
                const seenSources = new Set();
                for (const chunk of chunks) {
                    if (remaining <= 0) break;
                    if (!seenSources.has(chunk.id) && add(chunk)) seenSources.add(chunk.id);
                }
                for (const chunk of chunks) {
                    if (remaining <= 0) break;
                    add(chunk);
                }
            }
        }
        return selected.map(({ id, text }) => ({ id, text }));
    }

    return { search };
}
