import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalIndex } from '../local-retrieval.js';

test('small banks retain complete text and remove near-duplicate copies', () => {
    const original = 'I inherited a slow monthly backlog and interviewed five colleagues before building a shared intake form. The team measured a twenty percent reduction in processing delays that quarter.';
    const records = [
        { id: 'story', text: original, group: 'Q' },
        { id: 'version', text: original.replace('monthly', 'recurring'), group: 'Q' },
        { id: 'shorter', text: original.replace('slow ', '') },
        { id: 'other', text: 'I also built a payroll dashboard.\n\nIt tracked exceptions.' },
    ];
    assert.deepEqual(createLocalIndex(records).search(['payroll']).map(match => match.id), ['story', 'other']);
});

test('retrieval covers each question and reaches later passages in a long document', () => {
    const records = [
        { id: 'document', text: 'Annual leave and building access procedures. '.repeat(200) +
            '\n\nI mentored two apprentices, coached them through mock interviews, and supervised their first projects.' },
        { id: 'tools', text: 'I built Excel dashboards, drafted Word templates, scheduled Outlook mail, and presented in PowerPoint.' },
    ];
    const matches = createLocalIndex(records).search(
        ['Describe your leadership experience.', 'Do you use Microsoft Office Suite?'],
        { maxChars: 230 },
    );
    assert.deepEqual(matches.map(match => match.id), ['document', 'tools']);
    assert.match(matches[0].text, /mentored.*supervised/);
    assert.match(matches[1].text, /Excel.*Word.*Outlook.*PowerPoint/);
    assert.ok(matches.reduce((sum, { text }) => sum + text.length, 0) <= 230);
});

test('saved question hints affect matching and stay out of excerpts', () => {
    const answer = { id: 'answer', text: 'Each week I worked through the figures with two colleagues.', hint: 'How did you handle a disagreement?' };
    const index = createLocalIndex([
        { id: 'other', text: 'Building access procedures and annual leave. '.repeat(50) },
        answer,
    ]);
    assert.deepEqual(index.search(['Describe a conflict.'], { maxChars: 200 }), [
        { id: answer.id, text: answer.text },
    ]);
});

test('queries without matches return bounded evidence from multiple sources', () => {
    const index = createLocalIndex([
        { id: 'first', text: 'I presented a proposal to the finance committee.' },
        { id: 'second', text: 'I coordinated training for a team of five. '.repeat(20) },
        { id: 'blank', text: '   ' },
    ]);
    const results = index.search(['quokka'], { maxChars: 90 });
    assert.deepEqual(results.map(match => match.id), ['first', 'second']);
    assert.ok(results.reduce((sum, { text }) => sum + text.length, 0) <= 90);
    assert.deepEqual(index.search([], { maxChars: 0 }), []);
});

test('a bank just over the limit still fills the space with passages that did not match', () => {
    const story = { id: 'story', text: 'I kept a family of four housed over the winter by agreeing a payment plan.' };
    const records = [...Array(8)].map((_, i) => ({
        id: `file${i}`,
        text: [...Array(10)].map((_, k) => `Event${i}${k} needed chairs${i}${k}, permits${i}${k}, posters${i}${k} and volunteers${i}${k} at venue${i}${k}.`).join('\n\n'),
    }));
    const total = [...records, story].reduce((sum, { text }) => sum + text.length, 0);
    const results = createLocalIndex([...records, story]).search(['chairs00'], { maxChars: total - 200 });
    const size = results.reduce((sum, { text }) => sum + text.length, 0);
    assert.ok(size > total - 600 && size <= total - 200);
    assert.ok(results.some(({ text }) => text === story.text));
    assert.ok(results.every(({ text }) => /[.]$/.test(text)), 'filler passages are never cut short');
});

test('different forms of a word match', () => {
    const padding = [...Array(60)].map((_, i) => `Room${i} held desk${i}, lamp${i} and shelf${i}.`).join('\n\n');
    for (const [query, text] of [
        ['negotiation', 'I negotiated leases.'], ['budgeting', 'I set the annual budget.'],
        ['training', 'I trained six people.'], ['planning', 'I planned each launch.'],
        ['written work', 'I wrote briefs for court.'], ['teaching', 'I taught evening classes.'],
        ['engineering', 'I worked with engineers.'], ['manager', 'I managed two sites.'],
    ]) {
        // Listed last, so only a real match can bring it to the front.
        const last = createLocalIndex([{ id: 'padding', text: padding }, { id: 'hit', text }]).search([query], { maxChars: text.length });
        assert.equal(last[0].text, text, query);
    }
});

const passage = (employer, count, extra = '') =>
    `At ${employer} I managed ${count} staff across two sites, planned every weekly roster, handled payroll questions and reported progress to the regional director each month.${extra}`;

test('near-copies that state different facts are all kept, in small and large banks', () => {
    const padding = [...Array(80)].map((_, i) => `Room${i} held desk${i}, lamp${i} and shelf${i}.`).join('\n\n');
    const texts = [passage('Acme Foods', 'twelve'), passage('Beta Retail', 'twelve'), passage('Acme Foods', 'twelve', ' I also wrote the handover guide.')];
    const records = texts.map((text, i) => ({ id: `r${i}`, text }));
    const joined = { id: 'joined', text: texts.slice(0, 2).join('\n\n'), group: 'same file' };
    for (const maxChars of [100000, 1500]) {
        const search = list => createLocalIndex([...list, { id: 'padding', text: padding }]).search(['managed staff'], { maxChars })
            .map(match => match.text).join('\n\n');
        for (const text of texts) assert.ok(search(records).includes(text));
        // Similar paragraphs inside one document are not versions of each other.
        for (const text of texts.slice(0, 2)) assert.ok(search([joined]).includes(text));
    }
});

test('large banks drop repeated paragraphs and older versions of a paragraph', () => {
    const filler = key => [...Array(60)].map((_, i) => `${key}${i} held desk${key}${i}, lamp${key}${i} and shelf${key}${i}.`).join('\n\n');
    const doc = (id, text, group) => ({ id, group, text: `${filler(id)}\n\n${text}` });
    const hits = list => createLocalIndex(list).search(['managed staff'], { maxChars: 1000 }).filter(match => /managed/.test(match.text));
    assert.equal(hits([doc('a', passage('Acme', 'ten')), doc('b', passage('Acme', 'ten'))]).length, 1);
    const versions = hits([doc('a', passage('Acme', 'ten'), 'letter'), doc('b', passage('Acme', 'nine'), 'letter')]);
    assert.deepEqual(versions.map(match => match.id), ['a']);
});

test('a passage that skips over text is flagged', () => {
    const text = ['Alpha beta gamma.', 'Delta epsilon zeta.', 'Theta iota kappa.'].join('\n\n');
    const index = createLocalIndex([{ id: 'a', text }]);
    const search = queries => index.search(queries, { maxChars: 36 });
    assert.deepEqual(search(['alpha', 'kappa']).map(match => match.gap), [undefined, true]);
    assert.deepEqual(search(['alpha', 'delta']).map(match => match.gap), [undefined, undefined]);
});
