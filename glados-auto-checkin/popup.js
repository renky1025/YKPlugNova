(() => {
  'use strict';

  const STAGE_LABEL = {
    connecting: '连接输入通道',
    locating: '定位页面元素',
    verifying: '点击人机验证',
    waiting: '等待验证完成',
    checkin: '点击签到按钮',
    settling: '读取签到结果',
    done: '完成',
    error: '失败',
  };

  const startBtn = document.getElementById('startBtn');
  const diagBtn = document.getElementById('diagBtn');
  const waitRange = document.getElementById('waitRange');
  const waitValue = document.getElementById('waitValue');
  const badge = document.getElementById('runBadge');
  const stageLabel = document.getElementById('stageLabel');
  const detail = document.getElementById('detail');
  const spinner = document.getElementById('stageIcon');

  function setBadge(text, kind = '') {
    badge.textContent = text;
    badge.className = `badge ${kind}`;
  }

  function setStatus(label, text = '', busy = false) {
    stageLabel.textContent = label;
    detail.textContent = text;
    spinner.hidden = !busy;
  }

  function syncWait() {
    waitValue.textContent = `${(Number(waitRange.value) / 1000).toFixed(1)}s`;
    chrome.storage.local.set({ gcWaitMs: Number(waitRange.value) });
  }

  waitRange.addEventListener('input', syncWait);

  chrome.storage.local.get({ gcWaitMs: 4000 }, ({ gcWaitMs }) => {
    waitRange.value = String(gcWaitMs);
    syncWait();
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== 'GC_STATUS') return;
    const label = STAGE_LABEL[message.stage] || message.stage;
    if (message.stage === 'error') {
      setBadge('失败', 'err');
      setStatus(label, message.detail || '');
      return;
    }
    if (message.stage === 'done') return;
    setBadge('运行中', 'running');
    setStatus(label, message.detail || '', true);
  });

  diagBtn.addEventListener('click', () => {
    diagBtn.disabled = true;
    setStatus('诊断中…', '正在读取页面元素快照', true);
    chrome.runtime.sendMessage({ type: 'GC_DIAGNOSE' }, (response) => {
      diagBtn.disabled = false;
      if (chrome.runtime.lastError) {
        setStatus('诊断失败', chrome.runtime.lastError.message);
        return;
      }
      if (response && response.ok) {
        setStatus('诊断结果', response.text);
      } else {
        setStatus('诊断失败', (response && response.error) || '未知错误');
      }
    });
  });

  startBtn.addEventListener('click', () => {
    startBtn.disabled = true;
    setBadge('运行中', 'running');
    setStatus('正在启动…', '', true);
    detail.textContent = '';

    chrome.runtime.sendMessage(
      { type: 'GC_START', waitMs: Number(waitRange.value) },
      (response) => {
        startBtn.disabled = false;
        if (chrome.runtime.lastError) {
          setBadge('失败', 'err');
          setStatus('失败', chrome.runtime.lastError.message);
          return;
        }
        if (response && response.ok) {
          setBadge('成功', 'ok');
          setStatus('签到流程已执行', response.data.message || '');
        } else {
          setBadge('失败', 'err');
          setStatus('失败', (response && response.error) || '未知错误');
        }
      }
    );
  });
})();
