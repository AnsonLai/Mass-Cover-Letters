import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalIndex } from '../local-retrieval.js';

test('small banks retain complete text and remove near-duplicate copies', () => {
    const original = 'I inherited a slow monthly backlog and interviewed five colleagues before building a shared intake form. The team measured a twenty percent reduction in processing delays that quarter.';
    const records = [
        { id: 'story', text: original },
        { id: 'duplicate', text: original.replace('monthly', 'recurring') },
        { id: 'other', text: 'I also built a payroll dashboard.\n\nIt tracked exceptions.' },
    ];
    assert.deepEqual(createLocalIndex(records).search(['payroll']), [records[0], records[2]]);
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
