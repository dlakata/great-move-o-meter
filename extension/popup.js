const DEFAULTS = {
  enabled: true,
  alertOn: 'great',
  reveal: 'click',
  sound: true,
  showEval: true,
  showLastMoves: true,
  alertMate: true,
  thinkTime: 1500,
};

const $ = (id) => document.getElementById(id);
const save = (patch) => chrome.storage.sync.set(patch);
const seconds = (ms) => `${+(ms / 1000).toFixed(2)} s`;

chrome.storage.sync.get(DEFAULTS).then((s) => {
  for (const key of ['enabled', 'alertMate', 'sound', 'showEval', 'showLastMoves']) {
    $(key).checked = !!s[key];
    $(key).addEventListener('change', (e) => save({ [key]: e.target.checked }));
  }
  for (const name of ['alertOn', 'reveal']) {
    for (const input of document.querySelectorAll(`input[name=${name}]`)) {
      input.checked = input.value === s[name];
      input.addEventListener('change', () => save({ [name]: input.value }));
    }
  }
  $('thinkTime').value = s.thinkTime;
  $('thinkTimeOut').textContent = seconds(s.thinkTime);
  $('thinkTime').addEventListener('input', (e) => {
    $('thinkTimeOut').textContent = seconds(Number(e.target.value));
  });
  $('thinkTime').addEventListener('change', (e) => save({ thinkTime: Number(e.target.value) }));
});
