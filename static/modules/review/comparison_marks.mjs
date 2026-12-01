import {escapeHtml} from '../core/ui.mjs';

const mark = text => `<mark class="review-text-difference">${escapeHtml(text)}</mark>`;
const normalize = value => value.normalize('NFKC').replace(/\s+/gu, '').toUpperCase();

function changedCharacters(value, other) {
  if (normalize(value) === normalize(other)) return escapeHtml(value);
  if (value.length !== other.length) return mark(value);
  return Array.from(value, (character, index) => normalize(character) === normalize(other[index])
    ? escapeHtml(character) : mark(character)).join('');
}

export function dateTextDifference(required, observed) {
  const parts = /^(\d{4})([-./年])(\d{1,2})([-./月])(\d{1,2})(日?)$/u;
  const expected = parts.exec(required), actual = parts.exec(observed);
  if (!expected || !actual) return null;
  const fields = [1, 3, 5];
  const changed = fields.filter(index => Number(expected[index]) !== Number(actual[index]));
  if (!changed.length) return null;
  const render = (date, reference) => date.slice(1).map((value, index) => changed.includes(index + 1)
    ? changedCharacters(value, reference[index + 1]) : escapeHtml(value)).join('');
  return [render(expected, actual), render(actual, expected)];
}

export function sealTextDifference(required, observed, strictText = false) {
  if (!required || !observed) return null;
  const numberParts = /^(.*章\s*)([（(]\s*)?([0-9０-９]{1,3}|[①-⑳])(\s*[）)])?$/u;
  const expected = numberParts.exec(required), actual = numberParts.exec(observed);
  if (expected && actual && Boolean(expected[2]) === Boolean(expected[4])
    && Boolean(actual[2]) === Boolean(actual[4]) && normalize(expected[1]) === normalize(actual[1])) {
    if (normalize(expected[3]) === normalize(actual[3])) return null;
    const render = ([, prefix, left = '', number, right = ''], reference) =>
      `${escapeHtml(prefix + left)}${changedCharacters(number, reference[3])}${escapeHtml(right)}`;
    return [render(expected, actual), render(actual, expected)];
  }
  if (!strictText || /[\/／、;；或\n]/u.test(required)) return null;
  const indexCharacters = value => Array.from(value, (character, index) => ({character: normalize(character), index}))
    .filter(({character}) => character && character !== '(' && character !== ')');
  const expectedCharacters = indexCharacters(required), actualCharacters = indexCharacters(observed);
  if (expectedCharacters.length !== actualCharacters.length) return null;
  const changes = expectedCharacters.map(({character}, index) => character !== actualCharacters[index].character ? index : -1)
    .filter(index => index >= 0);
  if (changes.length !== 1) return null;
  const render = (text, highlight) => Array.from(text, (character, index) => index === highlight
    ? mark(character) : escapeHtml(character)).join('');
  const [index] = changes;
  return [render(required, expectedCharacters[index].index), render(observed, actualCharacters[index].index)];
}
