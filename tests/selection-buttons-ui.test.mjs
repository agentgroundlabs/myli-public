import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {JSDOM} from 'jsdom';

const source = process.env.MANNA_UI_SOURCE || fileURLToPath(new URL('../src/ui.ts', import.meta.url));
const html = process.env.MANNA_HTML
  ? fs.readFileSync(process.env.MANNA_HTML, 'utf8')
  : (await import(pathToFileURL(source))).page();
const lines = html.split('\n');
const names = ['languageChoices', 'selectedLanguages', 'captureIntro', 'constraintRow', 'bindBoundaryFields', 'readBoundaryForm', 'renderCandidates', 'bindCandidates', 'defaultBoundaries', 'optionList', 'bindReady'];
const functions = names.map(name => {
  const line = lines.find(line => line.startsWith('function ' + name + '('));
  assert(line, 'Missing selection helper: ' + name);
  return line;
});
const constants = ['var languageNames=', 'var purposeNames='].map(prefix => {
  const line = lines.find(line => line.startsWith(prefix));
  assert(line, 'Missing UI constants: ' + prefix);
  return line;
});

// Exercise the emitted selection helpers in isolation. No server, live network,
// provider, device API, or unrelated page bootstrap is executed by this fixture.
function fixture(run) {
  const dom = new JSDOM('<div id="app"></div>', {runScripts: 'outside-only'});
  const w = dom.window;
  w.fetch = () => { throw new Error('Real network is forbidden in selection tests'); };
  w.eval(`
    var app=document.getElementById('app'),state={screen:'preview',selected:[],network:{boundaries:{configured:true,desiredSize:2}},me:{languages:['ko']}},calls=[],notices=[],errors=[],saves=0;
    function $(id){return document.getElementById(id);}
    function esc(value){var span=document.createElement('span');span.textContent=String(value==null?'':value);return span.innerHTML.replaceAll('"','&quot;').replaceAll("'",'&#39;');}
    function readiness(){return state.r||{ready:false,preference:'pair',selectionMode:'browse'};}
    function lifecycle(){return 'running';}
    function mutate(path,body){calls.push({path:path,body:body});}
    function toast(text){notices.push(text);}
    function errorAt(id,text){errors.push(text);}
    function focus(){}
    function renderBoundarySettings(){}
    function renderDashboard(){}
    function draft(){if(!state.draft)state.draft={alias:'self',intro:'',boundaries:defaultBoundaries(),languages:['ko']};return state.draft;}
    function saveDraft(){saves++;}
    function nickname(){return 'Nickname';}
    function purposeIntro(){return 'Purpose';}
  `);
  w.eval(constants.join('\n') + '\n' + functions.join('\n'));
  const q = selector => {
    const element = w.app.querySelector(selector);
    assert(element, 'Missing ' + selector);
    return element;
  };
  const set = content => { w.app.innerHTML = content; };
  const candidates = (preference, desiredSize, ready = false, selectionMode = 'browse') => {
    w.state.r = {ready, preference, selectionMode};
    w.state.network.boundaries = {configured: true, desiredSize};
    w.state.selected = [];
    w.state.candidates = Array.from({length: 6}, (_, i) => ({id: 'person-' + i, alias: 'Person ' + i, intro: 'Approved intro ' + i, languages: ['ko']}));
    set(w.renderCandidates());
    w.bindCandidates();
  };
  const constraints = () => {
    set('<form><div id="composition-rows">' + w.constraintRow({attribute: 'gender', values: ['woman'], min: 0, max: 3, strength: 'desired'}, 0) + '</div><button type="button" id="add-constraint">Add</button><button type="button" id="consent-marker" aria-pressed="true">Consent</button></form>');
    q('form').onchange = () => q('#consent-marker').setAttribute('aria-pressed', 'false');
    w.bindBoundaryFields();
  };
  try {
    run({w, q, set, candidates, constraints});
  } finally {
    dom.window.close();
  }
}

test('selection buttons retain initial, multiple and empty language choices without submitting or mutating', () => fixture(({w, q, set}) => {
  assert.doesNotMatch(html, /<input\b[^>]*\btype\s*=\s*["']checkbox["']/i, 'The current emitted UI must contain no checkbox markup');
  set('<form>' + w.languageChoices(['ko'], 'intro-language') + '<button id="consent-marker" type="button" aria-pressed="true">Consent</button></form>');
  let changes = 0, submits = 0;
  q('form').onchange = () => { changes++; q('#consent-marker').setAttribute('aria-pressed', 'false'); };
  q('form').onsubmit = e => { e.preventDefault(); submits++; };
  w.bindBoundaryFields();
  assert.equal(q('[value="ko"]').getAttribute('aria-pressed'), 'true');
  assert.equal(q('[value="en"]').getAttribute('aria-pressed'), 'false');
  assert.equal(q('[value="en"]').tagName, 'BUTTON');
  assert.equal(q('[value="en"]').type, 'button');
  q('[value="en"]').click();
  assert.deepEqual(Array.from(w.selectedLanguages('intro-language')), ['ko', 'en']);
  assert.equal(q('#consent-marker').getAttribute('aria-pressed'), 'false');
  q('[value="ko"]').click();
  q('[value="en"]').click();
  assert.deepEqual(Array.from(w.selectedLanguages('intro-language')), []);
  assert.equal(changes, 3);
  assert.equal(submits, 0);
  assert.equal(w.calls.length, 0);
}));

test('captureIntro saves empty visible language choices and preserves them when controls are absent', () => fixture(({w, set}) => {
  set(w.languageChoices([], 'intro-language'));
  w.captureIntro();
  assert.deepEqual(Array.from(w.draft().languages), []);
  w.draft().languages = ['ja'];
  set('<p>No language controls</p>');
  w.captureIntro();
  assert.deepEqual(Array.from(w.draft().languages), ['ja']);
  assert.equal(w.saves, 2);
  assert.equal(w.calls.length, 0);
}));

test('composition buttons support multiple and empty values and rebind after attribute replacement', () => fixture(({w, q, constraints}) => {
  constraints();
  q('[data-constraint-values] [value="man"]').click();
  assert.deepEqual(Array.from(w.readBoundaryForm({}).composition[0].values), ['woman', 'man']);
  q('[data-constraint-values] [value="woman"]').click();
  q('[data-constraint-values] [value="man"]').click();
  assert.deepEqual(Array.from(w.readBoundaryForm({}).composition[0].values), []);
  const attribute = q('[data-constraint-field="attribute"]');
  attribute.value = 'experience';
  attribute.dispatchEvent(new w.Event('change', {bubbles: true}));
  assert.equal(w.app.querySelector('[data-constraint-values] input'), null);
  assert.deepEqual(Array.from(w.readBoundaryForm({}).composition[0].values), []);
  q('[data-constraint-values] [value="new"]').click();
  assert.deepEqual(Array.from(w.readBoundaryForm({}).composition[0].values), ['new']);
  assert.equal(q('#consent-marker').getAttribute('aria-pressed'), 'false');
  assert.equal(w.calls.length, 0);
}));

test('composition add/remove keeps the eight-condition cap, binds new choices and invalidates prior consent', () => fixture(({w, q, constraints}) => {
  constraints();
  q('#add-constraint').click();
  assert.equal(q('#consent-marker').getAttribute('aria-pressed'), 'false');
  const row = Array.from(w.app.querySelectorAll('[data-constraint]')).at(-1);
  row.querySelector('[value="man"]').click();
  assert.deepEqual(Array.from(w.readBoundaryForm({}).composition.at(-1).values), ['man']);
  for (let i = 0; i < 10; i++) q('#add-constraint').click();
  assert.equal(w.app.querySelectorAll('[data-constraint]').length, 8);
  assert(w.notices.some(text => text.includes('최대 8개')));
  q('#consent-marker').setAttribute('aria-pressed', 'true');
  q('[data-remove-constraint]').click();
  assert.equal(w.app.querySelectorAll('[data-constraint]').length, 7);
  assert.equal(q('#consent-marker').getAttribute('aria-pressed'), 'false');
  assert.equal(w.calls.length, 0);
}));

test('pair selection uses accessible native buttons and locally replaces or clears the selected person', () => fixture(({w, q, candidates}) => {
  candidates('pair', 2);
  assert.equal(w.app.querySelector('input[type="checkbox"]'), null);
  assert.equal(q('[data-person]').tagName, 'BUTTON');
  assert.equal(q('[data-person]').type, 'button');
  q('[data-person="person-0"]').click();
  assert.deepEqual(Array.from(w.state.selected), ['person-0']);
  assert.equal(q('#propose').disabled, false);
  q('[data-person="person-1"]').click();
  assert.deepEqual(Array.from(w.state.selected), ['person-1']);
  assert.equal(q('[data-person="person-0"]').getAttribute('aria-pressed'), 'false');
  assert.equal(q('[data-person="person-1"]').getAttribute('aria-pressed'), 'true');
  assert.equal(q('[data-person="person-1"] [data-person-label]').textContent, '선택됨');
  q('[data-person="person-1"]').click();
  assert.deepEqual(Array.from(w.state.selected), []);
  assert.equal(q('#propose').disabled, true);
  for (const button of w.app.querySelectorAll('[data-person]')) {
    assert(button.getAttribute('aria-label').includes('님 선택'));
    for (const id of button.getAttribute('aria-describedby').split(' ')) assert(w.document.getElementById(id));
  }
  assert.equal(w.calls.length, 0);
}));

test('group selection caps partners, allows deselection and does not automatically activate readiness or invite', () => fixture(({w, q, candidates}) => {
  candidates('group', 4);
  for (let i = 0; i < 3; i++) q('[data-person="person-' + i + '"]').click();
  assert.equal(q('#propose').disabled, false);
  q('[data-person="person-3"]').click();
  assert.deepEqual(Array.from(w.state.selected), ['person-0', 'person-1', 'person-2']);
  assert.equal(q('[data-person="person-3"]').getAttribute('aria-pressed'), 'false');
  q('[data-person="person-0"]').click();
  assert.equal(q('#propose').disabled, true);
  q('[data-person="person-3"]').click();
  assert.deepEqual(Array.from(w.state.selected), ['person-1', 'person-2', 'person-3']);
  assert.equal(w.calls.length, 0);
  assert.equal(w.readiness().ready, false);
  q('#propose').click();
  assert.equal(w.state.readyOpen, true);
  assert.equal(w.calls.length, 0);
}));

test('all group sizes keep the desired-size-minus-self cap and disable the explicit action after clearing', () => fixture(({w, q, candidates}) => {
  for (let size = 3; size <= 6; size++) {
    candidates('group', size);
    for (let i = 0; i < 6; i++) q('[data-person="person-' + i + '"]').click();
    assert.equal(w.state.selected.length, size - 1);
    assert.equal(q('#propose').disabled, false);
    for (let i = 0; i < size - 1; i++) q('[data-person="person-' + i + '"]').click();
    assert.equal(w.state.selected.length, 0);
    assert.equal(q('#propose').disabled, true);
  }
  assert.equal(w.calls.length, 0);
}));

test('ready language buttons bind correctly; empty choice blocks readiness until an explicit valid submit', () => fixture(({w, q, set}) => {
  set('<form id="ready-form"><div id="ready-languages">' + w.languageChoices(['ko'], 'ready-language') + '</div><input type="radio" name="selection-mode" value="browse" checked><button type="submit" id="ready-confirm">Ready</button><button type="button" id="ready-back">Back</button></form>');
  w.bindReady();
  q('[value="ko"]').click();
  assert.equal(w.calls.length, 0);
  q('form').requestSubmit();
  assert.equal(w.calls.length, 0);
  assert(w.errors.some(text => text.includes('언어를 한 개 이상')));
  q('[value="en"]').click();
  q('[value="ja"]').click();
  assert.equal(w.calls.length, 0);
  q('form').requestSubmit();
  assert.equal(w.calls.length, 1);
  assert.equal(w.calls[0].path, '/ready');
  assert.deepEqual(Array.from(w.calls[0].body.languages), ['en', 'ja']);
  assert.equal(w.calls[0].body.ready, true);
  assert.equal(w.calls[0].body.selectionMode, 'browse');
}));
