const copyButton = document.querySelector('.copy');
const quickStart = document.querySelector('#start pre');
if (copyButton && quickStart) {
  copyButton.addEventListener('click', async () => {
    const text = quickStart.textContent?.replace(/^Copy\s*/, '')?.trim() ?? '';
    if (!text) return;
    await navigator.clipboard.writeText(text);
    copyButton.textContent = 'Copied';
    setTimeout(() => {
      copyButton.textContent = 'Copy';
    }, 1600);
  });
}

const tablist = document.querySelector('[role="tablist"]');
const tabs = tablist ? [...tablist.querySelectorAll('[role="tab"]')] : [];
const selectTab = (tab) => {
  tabs.forEach((btn) => {
    const on = btn === tab;
    btn.setAttribute('aria-selected', String(on));
    btn.tabIndex = on ? 0 : -1;
    const panelId = btn.getAttribute('aria-controls');
    const panel = panelId ? document.getElementById(panelId) : null;
    if (panel) panel.hidden = !on;
  });
  tab.focus();
};

if (tabs.length > 0) {
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', (event) => {
      const key = event.key;
      if (key === 'ArrowRight') {
        event.preventDefault();
        selectTab(tabs[(i + 1) % tabs.length]);
      } else if (key === 'ArrowLeft') {
        event.preventDefault();
        selectTab(tabs[(i - 1 + tabs.length) % tabs.length]);
      } else if (key === 'Home') {
        event.preventDefault();
        selectTab(tabs[0]);
      } else if (key === 'End') {
        event.preventDefault();
        selectTab(tabs[tabs.length - 1]);
      }
    });
  });
  tabs.slice(1).forEach((tab) => {
    const panelId = tab.getAttribute('aria-controls');
    const panel = panelId ? document.getElementById(panelId) : null;
    if (panel) panel.hidden = true;
  });
}

const stageSequence = ['plan', 'produce', 'verify', 'release', 'done'];
const stageRows = [...document.querySelectorAll('#ledger-rows li')];
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const renderStage = (stage) => {
  document.documentElement.dataset.stage = stage;
  if (stage === 'done') {
    stageRows.forEach((row) => row.classList.add('active'));
    return;
  }

  const rank = { plan: 0, produce: 1, verify: 2, release: 3 }[stage] ?? 0;
  stageRows.forEach((row) => {
    const rowStage = row.getAttribute('data-stage') ?? 'plan';
    const rowRank = { plan: 0, produce: 1, verify: 2, release: 3 }[rowStage] ?? 0;
    row.classList.toggle('active', rowRank <= rank);
  });
};

if (reducedMotion) {
  renderStage('done');
} else {
  let index = 0;
  renderStage(stageSequence[index]);
  window.setInterval(() => {
    index = (index + 1) % stageSequence.length;
    renderStage(stageSequence[index]);
  }, 1800);
}
