(function () {
  var listEl = document.getElementById('card-list');
  var compactEl = document.getElementById('compact-summary');
  var api = window.DingtuFloatingCard;
  var ALLOWED_TONES = {
    high: 'tone-high',
    medium: 'tone-medium',
    mid: 'tone-mid',
    low: 'tone-low',
    critical: 'tone-critical',
  };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function renderEmpty() {
    listEl.replaceChildren();
    var box = el('div', 'empty');
    box.appendChild(document.createTextNode('暂无已绑定账号。'));
    box.appendChild(document.createElement('br'));
    box.appendChild(document.createTextNode('请在定途主窗口添加或导入本机账号。'));
    listEl.appendChild(box);
    compactEl.textContent = '定途 · 暂无活跃账号';
  }

  function render(snap) {
    var isCompact = Boolean(snap && snap.compact);
    document.body.dataset.compact = String(isCompact);
    var items = Array.isArray(snap && snap.items) ? snap.items : [];
    if (!items.length) {
      renderEmpty();
      return;
    }

    var fragment = document.createDocumentFragment();
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i] || {};
      var row = el('div', 'row');
      var topBar = el('div', 'row-top');
      topBar.appendChild(el('span', 'app-name', item.appName || item.appId || ''));
      topBar.appendChild(el('span', 'acct', item.accountLabel || ''));
      row.appendChild(topBar);

      var quotasWrap = el('div', 'quotas');
      var quotas = Array.isArray(item.quotas) ? item.quotas : [];
      if (quotas.length > 0) {
        for (var j = 0; j < quotas.length; j += 1) {
          var q = quotas[j] || {};
          var pct = typeof q.remainingPct === 'number' ? String(q.remainingPct) + '%' : '—';
          var toneCls = typeof q.tone === 'string' && ALLOWED_TONES[q.tone] ? ALLOWED_TONES[q.tone] : '';
          var pill = el('span', 'q-pill');
          pill.appendChild(el('span', '', q.label || ''));
          pill.appendChild(el('span', toneCls ? 'q-val ' + toneCls : 'q-val', pct));
          quotasWrap.appendChild(pill);
        }
      } else {
        var fallbackPill = el('span', 'q-pill');
        fallbackPill.appendChild(el('span', '', item.plan || item.quotaState || '就绪'));
        quotasWrap.appendChild(fallbackPill);
      }
      row.appendChild(quotasWrap);
      if (item.recommendedRelay && item.recommendedRelay.accountId && api && typeof api.relaySwitch === 'function') {
        var relayBtn = el('button', 'relay-btn', '推荐安全接力至 ' + (item.recommendedRelay.label || item.recommendedRelay.accountId));
        relayBtn.type = 'button';
        relayBtn.dataset.appId = item.appId;
        relayBtn.dataset.accountId = item.recommendedRelay.accountId;
        relayBtn.addEventListener('click', function () {
          this.disabled = true;
          api.relaySwitch(this.dataset.appId, this.dataset.accountId);
        });
        row.appendChild(relayBtn);
      }
      fragment.appendChild(row);
    }
    listEl.replaceChildren(fragment);

    var top = items[0];
    for (var k = 0; k < items.length; k += 1) {
      if (Array.isArray(items[k].quotas) && items[k].quotas.length > 0) {
        top = items[k];
        break;
      }
    }
    var topQuotas = Array.isArray(top.quotas) ? top.quotas.slice(0, 2) : [];
    var parts = [];
    for (var m = 0; m < topQuotas.length; m += 1) {
      var tq = topQuotas[m] || {};
      parts.push((tq.label || '') + ' ' + (typeof tq.remainingPct === 'number' ? String(tq.remainingPct) + '%' : '—'));
    }
    var qText = parts.length ? parts.join(' · ') : (top.plan || '就绪');
    compactEl.textContent = (top.appName || top.appId || '') + ' · ' + qText;
  }

  if (api && typeof api.onData === 'function') {
    api.onData(render);
  }
  document.getElementById('btn-refresh').addEventListener('click', function () { api && api.requestRefresh(); });
  document.getElementById('btn-main').addEventListener('click', function () { api && api.focusMain(); });
  document.getElementById('btn-close').addEventListener('click', function () { api && api.close(); });
  document.getElementById('btn-close-compact').addEventListener('click', function () { api && api.close(); });
  document.getElementById('btn-compact').addEventListener('click', function () { api && api.setCompact(true); });
  document.getElementById('btn-expand').addEventListener('click', function () { api && api.setCompact(false); });
})();
