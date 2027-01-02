const $ = (s) => document.querySelector(s);
// Synthetic branches: name, fresh + read pool, five-minute writes, output, read %.
const cases = [
  ['feat/search', 1000000, 80000, 32000, 70],
  ['fix/retry-loop', 500000, 40000, 12000, 40],
  ['refactor/parser', 2000000, 120000, 80000, 80],
];
const names = ['Fresh input', 'Cache read', 'Cache write', 'Output'];
const colors = ['#ffd285', '#cbfa81', '#ffa488', '#a4c9ff'];
// Sonnet 4.6 USD per million tokens, standard tier (src/core/pricing.js).
// All slider steps have integral thousandths of a dollar, including half cents.
const rates = [3, 0.3, 3.75, 15];
const dollars = (mills) => '$' + (mills / 1000).toFixed(mills % 10 ? 3 : 2);
const fmt = (n) => n.toLocaleString('en-US');
const slider = $('#mix');
let index = 0;
// Decorative paths behind the paper.
for (let i = 0; i < 26; i++) {
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute(
    'd',
    `M-10 ${185 + 9 * i} C170 ${185 + 9 * i} 120 ${520 + 11 * i} 310 ${410 + 9 * i} S460 ${64 + 10 * i} 630 ${90 + 10 * i}`,
  );
  $('.wires').append(path);
}
function element(tag, text = '') {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}
const buckets = names.map((name, i) => {
  const line = element('div');
  line.className = 'row';
  const tokens = element('span'),
    cost = element('span');
  line.append(element('span', name), tokens, cost);
  $('#lines').append(line);
  const bar = element('i');
  bar.style.backgroundColor = colors[i];
  $('.strip').append(bar);
  const row = $('tbody').insertRow();
  const swatch = element('i');
  swatch.style.backgroundColor = colors[i];
  row.insertCell().append(swatch, name);
  const quantity = row.insertCell();
  row.insertCell().textContent = rates[i].toFixed(2);
  return { tokens, cost, bar, quantity, amount: row.insertCell() };
});
function render() {
  const [name, pool, write, out] = cases[index];
  const read = (pool * Number(slider.value)) / 100;
  const counts = [pool - read, read, write, out];
  const mills = counts.map((n, i) => Math.round((n * rates[i]) / 1000));
  const sum = mills.reduce((a, b) => a + b);
  const price = dollars(sum);
  const total = fmt(pool + write + out);
  $('#repo-branch').textContent = name;
  $('.bill strong').textContent = price;
  $('#token-count').textContent = total + ' tokens';
  buckets.forEach(({ tokens, cost, bar, quantity, amount }, i) => {
    tokens.textContent = quantity.textContent = fmt(counts[i]);
    cost.textContent = amount.textContent = dollars(mills[i]);
    bar.style.width = (100 * mills[i]) / sum + '%';
  });
  $('#branch').textContent = name;
  $('#price').textContent = price;
  $('#total').textContent = total + ' tokens';
  $('#share').textContent = slider.value + '%';
  slider.setAttribute('aria-valuetext', slider.value + ' percent, estimated ' + price);
  $('#announce').textContent = name + ', ' + total + ' tokens, estimated ' + price;
}
function choose(i) {
  index = i;
  document
    .querySelectorAll('#branches button')
    .forEach((b, j) => b.setAttribute('aria-pressed', String(i === j)));
  slider.value = cases[i][4];
  render();
  const p = $('#paper');
  p.classList.remove('feed');
  void p.offsetWidth;
  p.classList.add('feed');
}
cases.forEach(([name], i) => {
  const b = document.createElement('button');
  const arrow = element('span', '→');
  arrow.setAttribute('aria-hidden', 'true');
  b.append($('#branch-icon').content.cloneNode(true), name, arrow);
  b.onclick = () => choose(i);
  $('#branches').append(b);
});
slider.oninput = render;
$('#reset').onclick = () => choose(index);
choose(0);
// Browsers can restore the range value *after* rebuilding the document on Back.
// Recompute from the restored control on the next frame, also on bfcache resumes.
window.addEventListener('pageshow', () => requestAnimationFrame(render));
const buttons = document.querySelectorAll('.installers button');
const panels = document.querySelectorAll('#method > div');
function selectInstall(index) {
  buttons.forEach((button, i) => {
    button.setAttribute('aria-pressed', String(i === index));
    panels[i].hidden = i !== index;
  });
}
buttons.forEach((button, i) => (button.onclick = () => selectInstall(i)));
selectInstall(0);
document.querySelectorAll('.copy').forEach((button) => {
  const commands = button.previousElementSibling;
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(commands.textContent);
      button.textContent = 'Copied ✓';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(commands);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = 'Selected · copy manually';
    }
  };
});
function openAnchor() {
  const target = document.getElementById(location.hash.slice(1));
  const details = target?.closest('details');
  if (details) details.open = true;
}
window.addEventListener('hashchange', openAnchor);
openAnchor();
