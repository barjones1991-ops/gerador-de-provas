const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

(async () => {
  const html = fs.readFileSync(path.join(__dirname, '../dashboard.html'), 'utf8');
  const { document, Event } = parseHTML(html);
  const main = [...document.querySelectorAll('script')].find(script => !script.src && script.textContent.includes('function renderExams'));
  assert.ok(main, 'script principal do painel');
  const own = { user_id: 'teacher-1', class_name: '6º ano A', term: '1º Bimestre', questions_count: 1, questions_score_total: 10, total_value: 10 };
  const exams = [
    { ...own, id: 'f', title: 'Frações e medidas', subject: 'Matemática', teacher: 'João', review_status: 'aprovada' },
    { ...own, id: 'g', title: 'Geometria', subject: 'Matemática', teacher: 'João', class_name: '7º ano A', review_status: 'aprovada' },
    { ...own, id: 'h', title: 'Brasil Colônia', subject: 'História', teacher: 'Ivone', review_status: 'rascunho' },
    { ...own, id: 'x', user_id: 'teacher-2', title: 'Prova de outra pessoa', subject: 'Matemática', teacher: 'João', review_status: 'aprovada' },
  ];
  const auth = {
    isAuthenticated: () => true, getCurrentUser: () => ({ id: 'teacher-1', email: 'professor@example.test' }),
    loadCurrentProfile: async () => ({ id: 'teacher-1', full_name: 'Professor', force_password_change: false }),
    authenticatedRequest: async endpoint => { assert.match(endpoint, /^\/exams\?user_id=eq\.teacher-1/); return exams; },
    hasRole: () => false, canReviewExams: () => false, canAccessPrintQueue: () => false,
    canManageSchools: () => false, canManageUsers: () => false, canEditExam: () => true, canDeleteExam: () => true,
  };
  let startup;
  const addListener = document.addEventListener.bind(document);
  document.addEventListener = (type, fn, ...args) => { if (type === 'DOMContentLoaded') startup = fn; else addListener(type, fn, ...args); };
  vm.runInNewContext(main.textContent, { document, window: { location: { search: '' } }, initAuthManager: () => auth, URLSearchParams, console, setTimeout, clearTimeout });
  await startup();
  const click = element => { assert.ok(element); element.dispatchEvent(new Event('click', { bubbles: true })); };
  const titles = () => [...document.querySelectorAll('.card-title')].map(e => e.textContent);
  const input = document.querySelector('#searchInput');
  const search = value => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); };

  assert.equal(titles().length, 3, 'não mostra provas de outro professor');
  search('  JOAO   matematica  ');
  assert.deepEqual(titles(), ['Frações e medidas', 'Geometria']);
  search('FRACOES');
  assert.deepEqual(titles(), ['Frações e medidas']);
  search('matematica');
  const classes = document.querySelector('#classFilter');
  Object.defineProperty(classes, 'value', { configurable: true, writable: true, value: '6º ano A' });
  classes.dispatchEvent(new Event('change', { bubbles: true }));
  click(document.querySelector('[data-stage="draft"]'));
  assert.deepEqual(titles(), []);
  click(document.querySelector('[data-show-all-stages]'));
  assert.equal(document.querySelector('[data-stage="all"]').getAttribute('aria-pressed'), 'true');
  assert.equal(classes.value, '6º ano A');
  assert.equal(input.value, 'matematica');
  assert.deepEqual(titles(), ['Frações e medidas']);
  search('matematica inexistente');
  assert.deepEqual(titles(), []);
  assert.equal(document.querySelector('[data-show-all-stages]'), null);
  click(document.querySelector('#clearFiltersBtn'));
  assert.equal(titles().length, 3);
  console.log('OK painel: busca sem acentos, termos combinados, filtros, etapas e escopo');
})().catch(error => { console.error(error); process.exitCode = 1; });
