// "May call" edges and the loops that need them, as the views read them from the browser model.
const test = require('node:test');
const assert = require('node:assert/strict');
const Model = require('../../wwwroot/js/analysis-model.js');

const node = (id) => ({ id, name: id, parentClass: 'C' });
const data = {
    methodGraph: { nodes: ['a', 'b', 'c', 'd', 'e'].map(node), edges: [{ from: 'b', to: 'a' }, { from: 'c', to: 'd' }, { from: 'd', to: 'c' }] },
    deadlocks: [['c', 'd', 'c']],
    mayCalls: [[0, 1], [2, 4]],     // [from, to] as positions in methodGraph.nodes
    possibleDeadlocks: [{ loop: ['b', 'a', 'b'], tangled: 5 }]
};
const m = Model.build(data);

test('a may call is an edge of the call graph, marked as such', () => {
    assert.deepEqual(m.calleesOf.get('a'), ['b']);
    assert.deepEqual(m.callersOf.get('e'), ['c']);
    assert.ok(m.mayEdges.has('a' + Model.SEP + 'b'));
    assert.ok(!m.mayEdges.has('b' + Model.SEP + 'a'));
});

test('possible loops come after the certain ones and keep the size of their tangle', () => {
    assert.deepEqual(m.cycles.map(c => [c.body, !!c.possible, c.tangled || 0]), [[['c', 'd'], false, 0], [['b', 'a'], true, 5]]);
});

test('a method only in possible loops is reported as possible, one in a certain loop is not', () => {
    assert.equal(Model.cycleInfo(m, 'a').possibleOnly, true);
    assert.equal(Model.cycleInfo(m, 'c').possibleOnly, false);
    assert.equal(Model.cycleInfo(m, 'e'), null);
});

const G = require('../../wwwroot/js/graph-utils.js');

test('may calls fill only the room the certain calls leave, so a wide interface cannot hide the callers', () => {
    // "go" calls an interface with four implementations and has two certain callers
    const out = new Map([['go', ['i1', 'i2', 'i3', 'i4', 'real']], ['x', ['go']], ['y', ['go']]]);
    const into = new Map([['go', ['x', 'y']]]);
    const graph = { calleesOf: out, callersOf: into, isMay: (from, to) => from === 'go' && to.startsWith('i') };
    const { levels, truncated } = G.callLevels('go', graph, { depth: 3, callees: true, callers: true, maxNodes: 5 });
    assert.deepEqual([...levels], [['go', 0], ['real', 1], ['x', -1], ['y', -1], ['i1', 1]]);
    assert.equal(truncated, true);
});

test('with room to spare, may calls are placed at their shortest distance like any call', () => {
    const graph = { calleesOf: new Map([['a', ['b', 'c']], ['b', ['d']]]), callersOf: new Map(), isMay: (from) => from === 'a' };
    const { levels, truncated } = G.callLevels('a', graph, { depth: 2, callees: true, callers: true, maxNodes: 120 });
    assert.deepEqual([...levels], [['a', 0], ['b', 1], ['c', 1], ['d', 2]]);
    assert.equal(truncated, false);
});

test('the reader is told when the may calls were cut off', () => {
    assert.match(Model.describeDiagnostics({ mayCallsTruncated: true }), /too many possible calls/);
});
