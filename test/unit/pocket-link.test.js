'use strict';

// CNC: Pocket "Link Loops / stay down" option (userData.camLinkLoops == "Yes"):
//
// Without it, every pocket ring is entered through the full cycle
//   G0 Z<clearance> → G0 XY → G0 Z0 → G1 plunge  ("Direct Plunge")
// even though the neighbouring ring is only a stepover away and the strip
// between them was already cleared by the previous ring.
//
// With it, the transition from ring N to ring N+1 is a stay-down link:
//   G1 Z<ring depth>  (rise in the previous ring's already-cut end column,
//                      only when the next ring starts at a shallower depth)
//   G1 X.. Y.. Z..    (link move at cut feed over the cleared strip)
// Retracts remain: before the first ring, after the last ring of the
// operation, and between operations.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { generateGcodeFromFixture } = require('./helpers/worker-sandbox');

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'cnc-square-pocket.json');

function linesOf(gcode) {
	return gcode.split(/\r?\n/).map(function(l) { return l.trim(); }).filter(function(l) { return l.length > 0; });
}

function count(lines, substr) {
	return lines.filter(function(l) { return l.indexOf(substr) !== -1; }).length;
}

function loadFixture() {
	return JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
}

const fixture = loadFixture();

// Baseline: option OFF (as shipped) — every ring gets its clearance hop
const off = generateGcodeFromFixture(fixture);
const offLines = linesOf(off);
const rings = count(offLines, 'move to z-safe height');
assert.ok(rings > 3, 'pocket fixture must contain multiple rings, got ' + rings);
assert.equal(count(offLines, 'Direct Plunge'), rings * 2, 'option OFF: every ring layer re-plunges');

// Option ON
const onFixture = loadFixture();
onFixture.toolpath.object.userData.camLinkLoops = 'Yes';
const on = generateGcodeFromFixture(onFixture);
const onLines = linesOf(on);

test('pocket link ON: clearance hop only before the first ring', () => {
	assert.equal(count(onLines, 'move to z-safe height'), 1,
		'exactly one clearance hop (before the first ring), got:\n' + on);
});

test('pocket link ON: no intermediate G0 Z0 rapid plunges between rings', () => {
	// "G0 Z0" precedes each Direct Plunge; with linking it must only appear
	// once, before the very first ring
	assert.equal(count(onLines, 'G0 Z0'), 1);
});

test('pocket link ON: plunges only where the head re-enters material', () => {
	// First ring: one Direct Plunge per depth layer. Every following ring's
	// first (shallowest) layer is reached by a stay-down link; only its
	// deeper layers still plunge in place (same XY as the ring above).
	assert.equal(count(onLines, 'Direct Plunge'), 2 + (rings - 1),
		'plunges: 2 on the first ring + 1 per deeper layer of every other ring');
});

test('pocket link ON: every ring-to-ring transition is a stay-down link', () => {
	// rise to the next ring's depth in the previous ring's cut-open end column
	const transitions = onLines.filter(function(l) { return l.indexOf('Move to link depth') !== -1; });
	assert.equal(transitions.length, rings - 1,
		'one depth move per transition between successive rings');
	// each rise is immediately followed by the G1 link move at cut feed
	for (let t = 0; t < onLines.length; t++) {
		if (onLines[t].indexOf('Move to link depth') !== -1) {
			assert.match(onLines[t + 1], /^G1 F\d+ X[\d.]+ Y[\d.]+ Z-?[\d.]+( S\d+)?$/,
				'link move at cut feed must follow the depth move: ' + onLines[t + 1]);
		}
	}
});

test('pocket link ON: ring cutting paths are unchanged (linking only re-enters)', () => {
	// linking must not alter where rings are cut, only how they are entered:
	// every G1 cut move of the OFF program must still be present in the ON
	// program, in the same order (the ON program additionally interleaves
	// the link moves to each ring's entry point)
	const cutsOf = function(lines) {
		return lines.filter(function(l) { return /^G1 F1000 X/.test(l) && l.indexOf('S1000') !== -1; })
			.map(function(l) { return l.replace(/\s*S\d+\s*$/, ''); });
	};
	const offCuts = cutsOf(offLines);
	const onCuts = cutsOf(onLines);
	let oi = 0;
	for (const cut of offCuts) {
		while (oi < onCuts.length && onCuts[oi] !== cut) oi++;
		assert.ok(oi < onCuts.length, 'OFF cut move missing from ON program: ' + cut);
		oi++;
	}
});

test('pocket link ON: program still ends with the retract to clearance', () => {
	const last = onLines.pop();
	assert.match(last, /^G0 Z7$/, 'final retract to Z7 must be kept');
});

test('pocket link OFF keeps byte-identical output to the checked-in golden', () => {
	const golden = fs.readFileSync(
		path.join(__dirname, '..', 'fixtures', 'golden', 'cnc-square-pocket.nc'), 'utf8');
	assert.equal(off, golden);
});
